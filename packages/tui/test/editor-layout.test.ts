import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { Editor, wordWrapLine } from "../src/components/editor.ts";
import { ScrollView } from "../src/components/scroll-view.ts";
import { Text } from "../src/components/text.ts";
import { VStack } from "../src/components/v-stack.ts";
import { renderLayoutFrame } from "../src/layout.ts";
import { type Component, Container, FAKE_CURSOR_START, renderFakeCursor } from "../src/tui.ts";
import { TuiAltScreen } from "../src/tui-alt-screen.ts";
import { stripTerminalSequences, visibleWidth } from "../src/utils.ts";
import { applyCompletion, createEditor, flushAutocomplete, sendKeys, typeText } from "./editor-fixtures.ts";
import { defaultEditorTheme } from "./test-themes.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

await describe("Editor rendering", async () => {
	for (const [width, top, bottom] of [
		[40, "─────────────── ↑ 9 more ───────────────", "─────────────── ↓ 4 more ───────────────"],
		[10, /^─── ↑/, /^─── ↓/],
	] as const) {
		// #6962: truncated indicators must fit the terminal without losing their color.
		await it(`renders colored scroll indicators at width ${width}`, () => {
			const borderColor = (text: string) => `\x1b[35m${text}\x1b[39m`;
			const editor = createEditor(width, 24, {}, { ...defaultEditorTheme, borderColor });
			editor.setText(Array.from({ length: 20 }, (_, index) => `line ${index}`).join("\n"));
			editor.render(width);
			for (let index = 0; index < 10; index++) {
				editor.handleInput("\x1b[A");
			}

			const lines = editor.render(width);
			const topBorder = lines[0];
			const bottomBorder = lines.at(-1);
			assert.ok(lines.length >= 3);
			assert.ok(bottomBorder !== undefined);
			for (const [border, expected] of [
				[topBorder, top],
				[bottomBorder, bottom],
			] as const) {
				const text = stripVTControlCharacters(border);
				if (typeof expected === "string") {
					assert.equal(text, expected);
				} else {
					assert.match(text, expected);
				}
				assert.equal(border, borderColor(text));
			}
			assert.deepEqual(
				lines.map(visibleWidth),
				Array.from({ length: lines.length }, () => width),
			);
		});
	}

	for (const [text, width, rows] of [
		["✅✅✅✅✅✅", 11, ["✅✅✅✅✅", "✅"]],
		["日本語テスト", 11, ["日本語テス", "ト"]],
		["Test ✅ OK 日本", 16, ["Test ✅ OK 日本"]],
		["0123456789✅", 11, ["0123456789", "✅"]],
		["ำabc", 8, ["ำabc"]],
		["ຳabc", 8, ["ຳabc"]],
		["Word1 Word2 Word3 Word4 Word5 Word6", 20, ["Word1 Word2 Word3", "Word4 Word5 Word6"]],
		["https://example.com/very/long/path", 16, ["https://example", ".com/very/long/", "path"]],
		["Word1   Word2    Word3", 50, ["Word1   Word2    Word3"]],
		["", 40, [""]],
	] as const) {
		await it(`wraps and pads ${JSON.stringify(text)} to width ${width}`, () => {
			const editor = createEditor(width);
			editor.setText(text);
			const rendered = editor.render(width).slice(1, -1);
			assert.deepEqual(
				rendered.map((line) => stripTerminalSequences(line).trimEnd()),
				rows,
			);
			for (const line of rendered) {
				assert.equal(visibleWidth(line), width);
			}
		});
	}

	for (const paddingX of [0, 1]) {
		await it(`keeps the cursor on an exactly full row until the next key (padding ${paddingX})`, () => {
			const width = 10 + paddingX;
			const editor = createEditor(width, 24, { paddingX });
			typeText(editor, "aaaaaaaaa");
			const rows = editor.render(width);
			assert.equal(rows.length, 3);
			assert.ok(rows[1].endsWith(renderFakeCursor(" ")));

			editor.handleInput("a");
			assert.equal(editor.render(width).length, 4);
		});
	}

	await it("renders the cursor on a wide grapheme without changing the row width", () => {
		const editor = createEditor();
		editor.setText("A✅B");
		sendKeys(editor, "\x1b[D", "\x1b[D");
		const [, row] = editor.render(20);
		assert.ok(row.includes(renderFakeCursor("✅")));
		assert.equal(visibleWidth(row), 20);
	});
});

await describe("Word wrapping", async () => {
	await it("reflows a rendered draft after editing, undo, insertion and padding changes", () => {
		const editor = createEditor();
		const content = (width: number) =>
			editor
				.render(width)
				.slice(1, -1)
				.map((line) => stripTerminalSequences(line).trimEnd());
		editor.setText("abcdefgh");
		assert.deepEqual(content(5), ["abcd", "efgh"]);
		editor.handleInput("\x7f");
		assert.deepEqual(content(5), ["abcd", "efg"]);
		editor.handleInput("\x1b[45;5u");
		assert.deepEqual(content(5), ["abcd", "efgh"]);
		editor.insertTextAtCursor("\nxy");
		assert.deepEqual(content(5), ["abcd", "efgh", "xy"]);
		editor.setPaddingX(1);
		assert.deepEqual(content(7), [" abcde", " fgh", " xy"]);
	});

	await it("reflows after an autocomplete callback edits the existing lines array in place", async () => {
		const editor = createEditor();
		editor.setText("abcdefgh");
		editor.render(5);
		editor.setAutocompleteProvider({
			getSuggestions: async (lines) => {
				lines[0] = "ABCD1234";
				return null;
			},
			applyCompletion,
		});
		editor.handleInput("\t");
		await flushAutocomplete();
		assert.deepEqual(
			editor
				.render(5)
				.slice(1, -1)
				.map((line) => stripTerminalSequences(line).trimEnd()),
			["ABCD", "1234"],
		);
		editor.handleInput("\x1b[A");
		assert.deepEqual(editor.getCursor(), { line: 0, col: 3 });
	});

	for (const [text, width, expected] of [
		["hello world test", 11, ["hello ", "world test"]],
		["hello world test", 12, ["hello world ", "test"]],
		["aaaaaaaaaaaa aaaa", 12, ["aaaaaaaaaaaa", " aaaa"]],
		["      aaaaaaaaaaaa", 12, ["      ", "aaaaaaaaaaaa"]],
		...(
			[
				[4, ["amet,    consectetur"]],
				[14, ["amet,              consectetur"]],
				[15, ["amet,               ", "consectetur"]],
				[25, ["amet,                         ", "consectetur"]],
				[26, ["amet,                         ", " consectetur"]],
				[37, ["amet,                         ", "            consectetur"]],
			] as const
		).map(
			([spaces, rows]) =>
				[
					`Lorem ipsum dolor sit amet,${" ".repeat(spaces)}consectetur`,
					30,
					["Lorem ipsum dolor sit ", ...rows],
				] as const,
		),
	] as const) {
		await it(`wraps whitespace at width ${width}: ${text}`, () => {
			assert.deepEqual(
				wordWrapLine(text, width).map((chunk) => chunk.text),
				expected,
			);
		});
	}

	await it("force-breaks when wide char after word boundary wrap still overflows", () => {
		// " " (1) + "a"*186 (186) + "你" (2) = 189 visible width
		// maxWidth = 187: backtracking to the space would leave 186 + 2 = 188 > 187,
		// so the algorithm must force-break before the wide char instead.
		const line = ` ${"a".repeat(186)}你`;
		const chunks = wordWrapLine(line, 187);

		for (const chunk of chunks) {
			assert.ok(
				visibleWidth(chunk.text) <= 187,
				`chunk "${chunk.text.slice(0, 20)}..." has visible width ${visibleWidth(chunk.text)}, expected <= 187`,
			);
		}
		// Verify no content is lost
		const reconstructed = chunks.map((c) => line.slice(c.startIndex, c.endIndex)).join("");
		assert.equal(reconstructed, line);
	});

	const marker = "[paste #1 +20 lines]";
	for (const [name, segments, first, last] of [
		["middle", ["A", marker, "B"], "A", undefined],
		["start", [marker, "B"], undefined, "B"],
		["end", ["A", marker], "A", undefined],
		["consecutive", [marker, "[paste #2 +30 lines]"], undefined, undefined],
		["followed by words", [marker, ..." hello world".split("")], undefined, "world"],
	] as const) {
		await it(`splits an oversized paste marker: ${name}`, () => {
			const line = segments.join("");
			let index = 0;
			const chunks = wordWrapLine(
				line,
				10,
				segments.map((segment) => {
					const data = { segment, index, input: line };
					index += segment.length;
					return data;
				}),
			);
			assert.deepEqual(chunks.map((chunk) => line.slice(chunk.startIndex, chunk.endIndex)).join(""), line);
			assert.equal(chunks.map((chunk) => chunk.text).join(""), line);
			for (const chunk of chunks) {
				assert.ok(visibleWidth(chunk.text) <= 10);
			}
			if (first !== undefined) {
				assert.equal(chunks.at(0)?.text, first);
			}
			if (last !== undefined) {
				assert.equal(chunks.at(-1)?.text.endsWith(last), true);
			}
		});
	}
});

await describe("Sticky column", async () => {
	// Helper: position cursor at a specific line and column
	function positionCursor(editor: Editor, line: number, col: number): void {
		// Go to line 0 first
		for (let i = 0; i < 20; i++) {
			editor.handleInput("\x1b[A");
		}
		// Go to target line
		for (let i = 0; i < line; i++) {
			editor.handleInput("\x1b[B");
		}
		// Go to target col
		editor.handleInput("\x01"); // Ctrl+A
		for (let i = 0; i < col; i++) {
			editor.handleInput("\x1b[C");
		}
	}

	await it("preserves target column when moving up through a shorter line", () => {
		const editor = createEditor();

		// Line 0: "2222222222x222" (x at col 10)
		// Line 1: "" (empty)
		// Line 2: "1111111111_111111111111" (_ at col 10)
		editor.setText("2222222222x222\n\n1111111111_111111111111");

		// Position cursor on _ (line 2, col 10)
		assert.deepEqual(editor.getCursor(), { line: 2, col: 23 }); // At end
		editor.handleInput("\x01"); // Ctrl+A - go to start of line
		for (let i = 0; i < 10; i++) {
			editor.handleInput("\x1b[C");
		} // Move right to col 10
		assert.deepEqual(editor.getCursor(), { line: 2, col: 10 });

		// Press Up - should move to empty line (col clamped to 0)
		editor.handleInput("\x1b[A"); // Up arrow
		assert.deepEqual(editor.getCursor(), { line: 1, col: 0 });

		// Press Up again - should move to line 0 at col 10 (on 'x')
		editor.handleInput("\x1b[A"); // Up arrow
		assert.deepEqual(editor.getCursor(), { line: 0, col: 10 });
	});

	await it("preserves target column when moving down through a shorter line", () => {
		const editor = createEditor();

		editor.setText("1111111111_111\n\n2222222222x222222222222");

		// Position cursor on _ (line 0, col 10)
		editor.handleInput("\x1b[A"); // Up to line 1
		editor.handleInput("\x1b[A"); // Up to line 0
		editor.handleInput("\x01"); // Ctrl+A
		for (let i = 0; i < 10; i++) {
			editor.handleInput("\x1b[C");
		}
		assert.deepEqual(editor.getCursor(), { line: 0, col: 10 });

		// Press Down - should move to empty line (col clamped to 0)
		editor.handleInput("\x1b[B"); // Down arrow
		assert.deepEqual(editor.getCursor(), { line: 1, col: 0 });

		// Press Down again - should move to line 2 at col 10 (on 'x')
		editor.handleInput("\x1b[B"); // Down arrow
		assert.deepEqual(editor.getCursor(), { line: 2, col: 10 });
	});

	await it("resets sticky column on horizontal movement (left arrow)", () => {
		const editor = createEditor();

		editor.setText("1234567890\n\n1234567890");

		// Start at line 2, col 5
		editor.handleInput("\x01"); // Ctrl+A
		for (let i = 0; i < 5; i++) {
			editor.handleInput("\x1b[C");
		}
		assert.deepEqual(editor.getCursor(), { line: 2, col: 5 });

		// Move up through empty line
		editor.handleInput("\x1b[A"); // Up - line 1, col 0
		editor.handleInput("\x1b[A"); // Up - line 0, col 5 (sticky)
		assert.deepEqual(editor.getCursor(), { line: 0, col: 5 });

		// Move left - resets sticky column
		editor.handleInput("\x1b[D"); // Left
		assert.deepEqual(editor.getCursor(), { line: 0, col: 4 });

		// Move down twice
		editor.handleInput("\x1b[B"); // Down - line 1, col 0
		editor.handleInput("\x1b[B"); // Down - line 2, col 4 (new sticky from col 4)
		assert.deepEqual(editor.getCursor(), { line: 2, col: 4 });
	});

	await it("resets sticky column on horizontal movement (right arrow)", () => {
		const editor = createEditor();

		editor.setText("1234567890\n\n1234567890");

		// Start at line 0, col 5
		editor.handleInput("\x1b[A"); // Up to line 1
		editor.handleInput("\x1b[A"); // Up to line 0
		editor.handleInput("\x01"); // Ctrl+A
		for (let i = 0; i < 5; i++) {
			editor.handleInput("\x1b[C");
		}
		assert.deepEqual(editor.getCursor(), { line: 0, col: 5 });

		// Move down through empty line
		editor.handleInput("\x1b[B"); // Down - line 1, col 0
		editor.handleInput("\x1b[B"); // Down - line 2, col 5 (sticky)
		assert.deepEqual(editor.getCursor(), { line: 2, col: 5 });

		// Move right - resets sticky column
		editor.handleInput("\x1b[C"); // Right
		assert.deepEqual(editor.getCursor(), { line: 2, col: 6 });

		// Move up twice
		editor.handleInput("\x1b[A"); // Up - line 1, col 0
		editor.handleInput("\x1b[A"); // Up - line 0, col 6 (new sticky from col 6)
		assert.deepEqual(editor.getCursor(), { line: 0, col: 6 });
	});

	await it("resets sticky column on typing", () => {
		const editor = createEditor();

		editor.setText("1234567890\n\n1234567890");

		// Start at line 2, col 8
		editor.handleInput("\x01"); // Ctrl+A
		for (let i = 0; i < 8; i++) {
			editor.handleInput("\x1b[C");
		}

		// Move up through empty line
		editor.handleInput("\x1b[A"); // Up
		editor.handleInput("\x1b[A"); // Up - line 0, col 8
		assert.deepEqual(editor.getCursor(), { line: 0, col: 8 });

		// Type a character - resets sticky column
		editor.handleInput("X");
		assert.deepEqual(editor.getCursor(), { line: 0, col: 9 });

		// Move down twice
		editor.handleInput("\x1b[B"); // Down - line 1, col 0
		editor.handleInput("\x1b[B"); // Down - line 2, col 9 (new sticky from col 9)
		assert.deepEqual(editor.getCursor(), { line: 2, col: 9 });
	});

	await it("resets sticky column on backspace", () => {
		const editor = createEditor();

		editor.setText("1234567890\n\n1234567890");

		// Start at line 2, col 8
		editor.handleInput("\x01"); // Ctrl+A
		for (let i = 0; i < 8; i++) {
			editor.handleInput("\x1b[C");
		}

		// Move up through empty line
		editor.handleInput("\x1b[A"); // Up
		editor.handleInput("\x1b[A"); // Up - line 0, col 8
		assert.deepEqual(editor.getCursor(), { line: 0, col: 8 });

		// Backspace - resets sticky column
		editor.handleInput("\x7f"); // Backspace
		assert.deepEqual(editor.getCursor(), { line: 0, col: 7 });

		// Move down twice
		editor.handleInput("\x1b[B"); // Down - line 1, col 0
		editor.handleInput("\x1b[B"); // Down - line 2, col 7 (new sticky from col 7)
		assert.deepEqual(editor.getCursor(), { line: 2, col: 7 });
	});

	await it("resets sticky column on Ctrl+A (move to line start)", () => {
		const editor = createEditor();

		editor.setText("1234567890\n\n1234567890");

		// Start at line 2, col 8
		editor.handleInput("\x01"); // Ctrl+A
		for (let i = 0; i < 8; i++) {
			editor.handleInput("\x1b[C");
		}

		// Move up - establishes sticky col 8
		editor.handleInput("\x1b[A"); // Up - line 1, col 0

		// Ctrl+A - resets sticky column to 0
		editor.handleInput("\x01"); // Ctrl+A
		assert.deepEqual(editor.getCursor(), { line: 1, col: 0 });

		// Move up
		editor.handleInput("\x1b[A"); // Up - line 0, col 0 (new sticky from col 0)
		assert.deepEqual(editor.getCursor(), { line: 0, col: 0 });
	});

	await it("resets sticky column on Ctrl+E (move to line end)", () => {
		const editor = createEditor();

		editor.setText("12345\n\n1234567890");

		// Start at line 2, col 3
		editor.handleInput("\x01"); // Ctrl+A
		for (let i = 0; i < 3; i++) {
			editor.handleInput("\x1b[C");
		}

		// Move up through empty line - establishes sticky col 3
		editor.handleInput("\x1b[A"); // Up - line 1, col 0
		editor.handleInput("\x1b[A"); // Up - line 0, col 3
		assert.deepEqual(editor.getCursor(), { line: 0, col: 3 });

		// Ctrl+E - resets sticky column to end
		editor.handleInput("\x05"); // Ctrl+E
		assert.deepEqual(editor.getCursor(), { line: 0, col: 5 });

		// Move down twice
		editor.handleInput("\x1b[B"); // Down - line 1, col 0
		editor.handleInput("\x1b[B"); // Down - line 2, col 5 (new sticky from col 5)
		assert.deepEqual(editor.getCursor(), { line: 2, col: 5 });
	});

	await it("resets sticky column on word movement (Ctrl+Left)", () => {
		const editor = createEditor();

		editor.setText("hello world\n\nhello world");

		// Start at end of line 2 (col 11)
		assert.deepEqual(editor.getCursor(), { line: 2, col: 11 });

		// Move up through empty line - establishes sticky col 11
		editor.handleInput("\x1b[A"); // Up - line 1, col 0
		editor.handleInput("\x1b[A"); // Up - line 0, col 11
		assert.deepEqual(editor.getCursor(), { line: 0, col: 11 });

		// Ctrl+Left - word movement resets sticky column
		editor.handleInput("\x1b[1;5D"); // Ctrl+Left
		assert.deepEqual(editor.getCursor(), { line: 0, col: 6 }); // Before "world"

		// Move down twice
		editor.handleInput("\x1b[B"); // Down - line 1, col 0
		editor.handleInput("\x1b[B"); // Down - line 2, col 6 (new sticky from col 6)
		assert.deepEqual(editor.getCursor(), { line: 2, col: 6 });
	});

	await it("resets sticky column on word movement (Ctrl+Right)", () => {
		const editor = createEditor();

		editor.setText("hello world\n\nhello world");

		// Start at line 0, col 0
		editor.handleInput("\x1b[A"); // Up
		editor.handleInput("\x1b[A"); // Up
		editor.handleInput("\x01"); // Ctrl+A
		assert.deepEqual(editor.getCursor(), { line: 0, col: 0 });

		// Move down through empty line - establishes sticky col 0
		editor.handleInput("\x1b[B"); // Down - line 1, col 0
		editor.handleInput("\x1b[B"); // Down - line 2, col 0
		assert.deepEqual(editor.getCursor(), { line: 2, col: 0 });

		// Ctrl+Right - word movement resets sticky column
		editor.handleInput("\x1b[1;5C"); // Ctrl+Right
		assert.deepEqual(editor.getCursor(), { line: 2, col: 5 }); // After "hello"

		// Move up twice
		editor.handleInput("\x1b[A"); // Up - line 1, col 0
		editor.handleInput("\x1b[A"); // Up - line 0, col 5 (new sticky from col 5)
		assert.deepEqual(editor.getCursor(), { line: 0, col: 5 });
	});

	await it("resets sticky column on undo", () => {
		const editor = createEditor();

		editor.setText("1234567890\n\n1234567890");

		// Go to line 0, col 8
		editor.handleInput("\x1b[A"); // Up to line 1
		editor.handleInput("\x1b[A"); // Up to line 0
		editor.handleInput("\x01"); // Ctrl+A
		for (let i = 0; i < 8; i++) {
			editor.handleInput("\x1b[C");
		}
		assert.deepEqual(editor.getCursor(), { line: 0, col: 8 });

		// Move down through empty line - establishes sticky col 8
		editor.handleInput("\x1b[B"); // Down - line 1, col 0
		editor.handleInput("\x1b[B"); // Down - line 2, col 8 (sticky)
		assert.deepEqual(editor.getCursor(), { line: 2, col: 8 });

		// Type something to create undo state - this clears sticky and sets col to 9
		editor.handleInput("X");
		assert.equal(editor.getText(), "1234567890\n\n12345678X90");
		assert.deepEqual(editor.getCursor(), { line: 2, col: 9 });

		// Move up - establishes new sticky col 9
		editor.handleInput("\x1b[A"); // Up - line 1, col 0
		editor.handleInput("\x1b[A"); // Up - line 0, col 9
		assert.deepEqual(editor.getCursor(), { line: 0, col: 9 });

		// Undo - resets sticky column and restores cursor to line 2, col 8
		editor.handleInput("\x1b[45;5u"); // Ctrl+- (undo)
		assert.equal(editor.getText(), "1234567890\n\n1234567890");
		assert.deepEqual(editor.getCursor(), { line: 2, col: 8 });

		// Move up - should capture new sticky from restored col 8, not old col 9
		editor.handleInput("\x1b[A"); // Up - line 1, col 0
		editor.handleInput("\x1b[A"); // Up - line 0, col 8 (new sticky from restored position)
		assert.deepEqual(editor.getCursor(), { line: 0, col: 8 });
	});

	await it("handles multiple consecutive up/down movements", () => {
		const editor = createEditor();

		editor.setText("1234567890\nab\ncd\nef\n1234567890");

		// Start at line 4, col 7
		editor.handleInput("\x01"); // Ctrl+A
		for (let i = 0; i < 7; i++) {
			editor.handleInput("\x1b[C");
		}
		assert.deepEqual(editor.getCursor(), { line: 4, col: 7 });

		// Move up multiple times through short lines
		editor.handleInput("\x1b[A"); // Up - line 3, col 2 (clamped)
		editor.handleInput("\x1b[A"); // Up - line 2, col 2 (clamped)
		editor.handleInput("\x1b[A"); // Up - line 1, col 2 (clamped)
		editor.handleInput("\x1b[A"); // Up - line 0, col 7 (restored)
		assert.deepEqual(editor.getCursor(), { line: 0, col: 7 });

		// Move down multiple times - sticky should still be 7
		editor.handleInput("\x1b[B"); // Down - line 1, col 2
		editor.handleInput("\x1b[B"); // Down - line 2, col 2
		editor.handleInput("\x1b[B"); // Down - line 3, col 2
		editor.handleInput("\x1b[B"); // Down - line 4, col 7 (restored)
		assert.deepEqual(editor.getCursor(), { line: 4, col: 7 });
	});

	await it("moves correctly through wrapped visual lines without getting stuck", () => {
		const editor = createEditor(15, 24);

		// Line 0: short
		// Line 1: 30 chars = wraps to 3 visual lines at width 10 (after padding)
		editor.setText("short\n123456789012345678901234567890");
		editor.render(15); // This gives 14 layout width

		// Position at end of line 1 (col 30)
		assert.deepEqual(editor.getCursor(), { line: 1, col: 30 });

		// Move up repeatedly - should traverse all visual lines of the wrapped text
		// and eventually reach line 0
		editor.handleInput("\x1b[A"); // Up - to previous visual line within line 1
		assert.equal(editor.getCursor().line, 1);

		editor.handleInput("\x1b[A"); // Up - another visual line
		assert.equal(editor.getCursor().line, 1);

		editor.handleInput("\x1b[A"); // Up - should reach line 0
		assert.equal(editor.getCursor().line, 0);
	});

	await it("handles setText resetting sticky column", () => {
		const editor = createEditor();

		editor.setText("1234567890\n\n1234567890");

		// Establish sticky column
		editor.handleInput("\x01"); // Ctrl+A
		for (let i = 0; i < 8; i++) {
			editor.handleInput("\x1b[C");
		}
		editor.handleInput("\x1b[A"); // Up

		// setText should reset sticky column
		editor.setText("abcdefghij\n\nabcdefghij");
		assert.deepEqual(editor.getCursor(), { line: 2, col: 10 }); // At end

		// Move up - should capture new sticky from current position (10)
		editor.handleInput("\x1b[A"); // Up - line 1, col 0
		editor.handleInput("\x1b[A"); // Up - line 0, col 10
		assert.deepEqual(editor.getCursor(), { line: 0, col: 10 });
	});

	await it("uses the current column after pressing Right at the end of the prompt", () => {
		const editor = createEditor();

		// Line 0: 20 chars with 'x' at col 10
		// Line 1: empty
		// Line 2: 10 chars ending with '_'
		editor.setText("111111111x1111111111\n\n333333333_");

		// Go to line 0, press Ctrl+E (end of line) - col 20
		editor.handleInput("\x1b[A"); // Up to line 1
		editor.handleInput("\x1b[A"); // Up to line 0
		editor.handleInput("\x05"); // Ctrl+E - move to end of line
		assert.deepEqual(editor.getCursor(), { line: 0, col: 20 });

		// Move down to line 2 - cursor clamped to col 10 (end of line)
		editor.handleInput("\x1b[B"); // Down to line 1, col 0
		editor.handleInput("\x1b[B"); // Down to line 2, col 10 (clamped)
		assert.deepEqual(editor.getCursor(), { line: 2, col: 10 });

		// Press Right at end of prompt - nothing visible happens, but sets preferredVisualCol to 10
		editor.handleInput("\x1b[C"); // Right - can't move, but sets preferredVisualCol
		assert.deepEqual(editor.getCursor(), { line: 2, col: 10 }); // Still at same position

		// Move up twice to line 0 - should use preferredVisualCol (10) to land on 'x'
		editor.handleInput("\x1b[A"); // Up to line 1, col 0
		editor.handleInput("\x1b[A"); // Up to line 0, col 10 (on 'x')
		assert.deepEqual(editor.getCursor(), { line: 0, col: 10 });
	});

	await it("handles editor resizes when preferredVisualCol is on the same line", () => {
		// Create editor with wider terminal
		const editor = createEditor(80, 24);

		editor.setText("12345678901234567890\n\n12345678901234567890");

		// Start at line 2, col 15
		editor.handleInput("\x01"); // Ctrl+A
		for (let i = 0; i < 15; i++) {
			editor.handleInput("\x1b[C");
		}

		// Move up through empty line - establishes sticky col 15
		editor.handleInput("\x1b[A"); // Up
		editor.handleInput("\x1b[A"); // Up - line 0, col 15
		assert.deepEqual(editor.getCursor(), { line: 0, col: 15 });

		// Render with narrower width to simulate resize
		editor.render(12); // Width 12

		// Move down - sticky should be clamped to new width
		editor.handleInput("\x1b[B"); // Down - line 1
		editor.handleInput("\x1b[B"); // Down - line 2, col should be clamped
		assert.equal(editor.getCursor().col, 4);
	});

	await it("handles editor resizes when preferredVisualCol is on a different line", () => {
		const editor = createEditor(80, 24);

		// Create a line that wraps into multiple visual lines at width 10
		// "12345678901234567890" = 20 chars, wraps to 2 visual lines at width 10
		editor.setText("short\n12345678901234567890");

		// Go to line 1, col 15
		editor.handleInput("\x01"); // Ctrl+A
		for (let i = 0; i < 15; i++) {
			editor.handleInput("\x1b[C");
		}
		assert.deepEqual(editor.getCursor(), { line: 1, col: 15 });

		// Move up to establish sticky col 15
		editor.handleInput("\x1b[A"); // Up to line 0
		// Line 0 has only 5 chars, so cursor at col 5
		assert.deepEqual(editor.getCursor(), { line: 0, col: 5 });

		// Narrow the editor
		editor.render(10);

		// Move down - preferredVisualCol was 15, but width is 10
		// Should land on line 1, clamped to width (visual col 9, which is logical col 9)
		editor.handleInput("\x1b[B"); // Down to line 1
		assert.deepEqual(editor.getCursor(), { line: 1, col: 8 });

		// Move up
		editor.handleInput("\x1b[A"); // Up - should go to line 0
		assert.deepEqual(editor.getCursor(), { line: 0, col: 5 }); // Line 0 only has 5 chars

		// Restore the original width
		editor.render(80);

		// Move down - preferredVisualCol was kept at 15
		editor.handleInput("\x1b[B"); // Down to line 1
		assert.deepEqual(editor.getCursor(), { line: 1, col: 15 });
	});

	await it("rewrapped lines: target fits current visual column", () => {
		const editor = createEditor(80, 24);
		editor.setText("abcdefghijklmnopqr\n123456789012345678");

		positionCursor(editor, 0, 18);
		assert.deepEqual(editor.getCursor(), { line: 0, col: 18 });

		// Narrow to width 10 (layoutWidth = 9).
		// Line 0 last segment has visual col max 9, line 1 first segment max 8
		editor.render(10);

		// Move down: cursor clamps to 8
		editor.handleInput("\x1b[B");
		assert.deepEqual(editor.getCursor(), { line: 1, col: 8 });

		// Widen back. Move up, the current visual col wins
		editor.render(80);
		editor.handleInput("\x1b[A");
		assert.deepEqual(editor.getCursor(), { line: 0, col: 8 });

		// Preferred was cleared by the rewrapped branch
		editor.handleInput("\x1b[B");
		assert.deepEqual(editor.getCursor(), { line: 1, col: 8 });
	});

	await it("rewrapped lines: target shorter than current visual column", () => {
		const editor = createEditor(80, 24);
		editor.setText("abcdefghijklmnopqr\n123456789012345678\nab");

		positionCursor(editor, 0, 18);
		assert.deepEqual(editor.getCursor(), { line: 0, col: 18 });

		// Narrow to width 10 (layoutWidth = 9). Moving down clamps to col 8
		editor.render(10);
		editor.handleInput("\x1b[B");
		assert.deepEqual(editor.getCursor(), { line: 1, col: 8 });

		// Widen the editor
		editor.render(80);

		// Move down to short line "ab".
		// preferredVisualCol is replaced with current visual col (8), cursor clamps to 2
		editor.handleInput("\x1b[B");
		assert.deepEqual(editor.getCursor(), { line: 2, col: 2 });

		// Moving up restores to preferred col 8
		editor.handleInput("\x1b[A");
		assert.deepEqual(editor.getCursor(), { line: 1, col: 8 });
	});
});

await describe("Layout cache", async () => {
	// #8029: rewrapping the entire draft on each cursor move stalled editing large prompts.
	await it("moves through a 5,000-line draft within the CPU budget", () => {
		const editor = createEditor();
		const line = "The quick brown fox jumps over the lazy dog and keeps running across the field. ";
		editor.setText(Array.from({ length: 5_000 }, (_, i) => `${i} ${line}${line}`).join("\n"));
		editor.render(80);

		// Measure CPU time so a busy host cannot charge preemption to the editor.
		const start = process.cpuUsage();
		for (let i = 0; i < 200; i++) {
			editor.handleInput("\x1b[A");
			editor.render(80);
		}
		const { user, system } = process.cpuUsage(start);
		const cpuMs = (user + system) / 1_000;

		// Each logical line wraps to three visual rows. Up moves one visual row.
		assert.equal(editor.getCursor().line, 4_933);
		assert.ok(cpuMs < 1_000, `200 Up presses used ${cpuMs.toFixed(0)} ms of CPU time`);
	});

	await it("draws the cursor on the completed line when a provider returns a column beyond its end", async () => {
		const editor = createEditor();
		editor.setText("ab\nsecond\nthird");
		sendKeys(editor, "\x1b[A", "\x1b[A", "\x05");
		editor.setAutocompleteProvider({
			getSuggestions: async () => ({ items: [{ value: "abc", label: "abc" }], prefix: "ab" }),
			applyCompletion: (lines, cursorLine) => ({ lines: ["abc", ...lines.slice(1)], cursorLine, cursorCol: 9 }),
		});
		editor.handleInput("\t");
		await flushAutocomplete();

		assert.equal(editor.getText(), "abc\nsecond\nthird");
		assert.deepEqual(
			editor
				.render(40)
				.slice(1, -1)
				.map((line) => line.includes(FAKE_CURSOR_START)),
			[true, false, false],
		);
	});

	await it("wraps an edited line again", () => {
		const editor = createEditor();
		editor.setText("short\nlast");
		editor.render(20);
		editor.handleInput("\x1b[A");
		editor.handleInput("\x05"); // Ctrl+E
		editor.handleInput(" and now long enough to wrap");
		editor.render(20);

		// Line 0 now wraps; Down from its first row stays on line 0.
		editor.handleInput("\x01"); // Ctrl+A
		editor.handleInput("\x1b[B");
		assert.equal(editor.getCursor().line, 0);
		editor.handleInput("\x1b[B");
		editor.handleInput("\x1b[B");
		assert.equal(editor.getCursor().line, 1);
	});

	await it("wraps again when the width changes", () => {
		const editor = createEditor();
		editor.setText("aaaa bbbb cccc dddd eeee\nlast");
		editor.render(40);
		editor.handleInput("\x1b[A");
		assert.deepEqual(editor.getCursor(), { line: 0, col: 4 });

		editor.handleInput("\x1b[B");
		editor.render(10);
		editor.handleInput("\x1b[A");
		// At width 9 line 0 wraps to four rows; Up from col 4 of line 1 lands on col 4 of the last one, "dddd eeee".
		assert.deepEqual(editor.getCursor(), { line: 0, col: 19 });
	});
});

await describe("Bounded-height editor rendering", async () => {
	const draft = Array.from({ length: 10 }, (_, i) => `row-${i + 1}`).join("\n");
	const theme = { ...defaultEditorTheme, borderColor: (text: string) => `\x1b[31m${text}\x1b[39m` };

	function mountDock(terminal: VirtualTerminal, create: (tui: TuiAltScreen) => Editor, copied: string[] = []) {
		const tui = new TuiAltScreen(terminal, true, undefined, {
			copyOnSelect: false,
			copySelection: async (text) => {
				copied.push(text);
				return true;
			},
		});
		const editor = create(tui);
		editor.setText(draft);
		const slot = new Container();
		slot.addChild(editor);
		const widgets = new Text("", 0, 0);
		const history = Array.from(
			{ length: 12 },
			(_, i) => `${(i + 1) % 3 === 0 ? "\x1b]133;A\x07" : ""}history ${i + 1}`,
		).join("\n");
		tui.setLayoutRoot(
			new VStack([
				{
					component: new ScrollView(new Text(history, 0, 0), { follow: "end", primary: true }),
					basis: 0,
					grow: 1,
					minSize: 1,
				},
				new VStack([
					{ component: widgets, shrink: 1 },
					{ component: slot, minSize: 3 },
					{ component: new Text("footer 1\nfooter 2", 0, 0), shrink: 0 },
				]),
			]),
		);
		tui.setFocus(editor);
		tui.start();
		const rows = () => terminal.getViewport().map((line) => stripVTControlCharacters(line).trimEnd());
		const borders = () => rows().flatMap((line, i) => (line.startsWith("──") && line.endsWith("──") ? [i] : []));
		return { tui, editor, widgets, rows, borders };
	}

	await it("keeps the selected completion visible and suspends the menu when only draft chrome fits (#1041)", async (t) => {
		const terminal = new VirtualTerminal(64, 7);
		const { tui, editor, rows, borders } = mountDock(terminal, (ui) => new Editor(ui, theme));
		t.after(() => tui.stop({ preserveScreen: true }));
		const submitted: string[] = [];
		editor.onSubmit = (text) => {
			submitted.push(text);
		};
		editor.setAutocompleteProvider({
			getSuggestions: async (lines, line, col) => {
				const prefix = (lines[line] ?? "").slice(0, col);
				if (prefix !== "p" && prefix !== "s") {
					return null;
				}
				const matches = prefix === "p" ? ["project-a", "project-b", "project-c"] : ["single"];
				return { prefix, items: matches.map((value) => ({ value, label: value })) };
			},
			applyCompletion,
		});
		editor.setText("previous\np");
		terminal.sendInput("\t");
		await terminal.waitForRender(tui);
		assert.deepEqual(borders(), [1, 3]);
		assert.equal(rows()[2], "p");
		assert.equal(rows()[4], "→ project-a");
		terminal.sendInput("\x1b[6~");
		await terminal.waitForRender(tui);
		assert.equal(rows()[4], "→ project-b");

		terminal.resize(64, 6);
		await terminal.waitForRender(tui);
		assert.deepEqual(borders(), [1, 3]);
		assert.equal(editor.isShowingAutocomplete(), false);
		const latest = tui.viewportTop;
		for (const [key, top] of [
			["\x1b[5~", latest - 1], // PageUp
			["\x1b[6~", latest], // PageDown
			["\x1b[1;5H", 0], // Ctrl+Home
			["\x1b[1;5F", latest], // Ctrl+End
			["\x1b[1;5A", latest - 3], // Previous prompt
			["\x1b[1;5B", latest], // Next prompt
		] as const) {
			terminal.sendInput(key);
			await terminal.waitForRender(tui);
			assert.equal(tui.viewportTop, top);
		}
		assert.deepEqual(editor.getCursor(), { line: 1, col: 1 });
		terminal.sendInput("\t");
		assert.equal(editor.getText(), "previous\np");
		terminal.resize(64, 7);
		await terminal.waitForRender(tui);
		assert.equal(rows()[4], "→ project-b");
		terminal.sendInput("\x1b[5~");
		await terminal.waitForRender(tui);
		assert.equal(rows()[4], "→ project-a");
		terminal.sendInput("\x1b[6~");
		await terminal.waitForRender(tui);
		assert.equal(rows()[4], "→ project-b");
		assert.equal(tui.viewportTop, latest);
		terminal.sendInput("\x1b[<65;3;5M");
		await terminal.waitForRender(tui);
		assert.equal(rows()[4], "→ project-c");
		terminal.sendInput("\x1b[<0;3;5M");
		terminal.sendInput("\x1b[<0;3;5m");
		await terminal.waitForRender(tui);
		assert.equal(editor.getText(), "previous\nproject-c");

		editor.setText("previous\np");
		terminal.sendInput("\t");
		await terminal.waitForRender(tui);
		terminal.resize(64, 6);
		await terminal.waitForRender(tui);
		terminal.sendInput("\x1b[A");
		assert.equal(editor.getCursor().line, 0);
		terminal.sendInput("\r");
		assert.deepEqual(submitted, ["previous\np"]);

		editor.setText("s");
		terminal.sendInput("\t");
		await terminal.waitForRender(tui);
		assert.equal(editor.getText(), "s");
		terminal.resize(64, 7);
		await terminal.waitForRender(tui);
		assert.equal(rows()[4], "→ single");
		terminal.sendInput("\t");
		assert.equal(editor.getText(), "single");
	});

	await it("keeps five draft rows at 64x12 and keeps both borders through growth, landscape, and cover-screen paste", async (t) => {
		const terminal = new VirtualTerminal(64, 12);
		const { tui, editor, widgets, rows, borders } = mountDock(terminal, (ui) => new Editor(ui, theme));
		t.after(() => tui.stop({ preserveScreen: true }));
		await terminal.waitForRender(tui);
		assert.deepEqual(borders(), [3, 9]);
		assert.match(rows()[3] ?? "", /↑ 5 more/);

		widgets.setText("Agents\nworking\nthinking\nqueued");
		tui.requestRender();
		await terminal.waitForRender(tui);
		assert.deepEqual(borders(), [4, 9]);
		assert.match(rows()[4] ?? "", /↑ 6 more/);
		widgets.setText("");
		tui.requestRender();
		await terminal.waitForRender(tui);
		assert.deepEqual(borders(), [3, 9]);

		for (const [height, bottom, hidden] of [
			[9, 6, 6],
			[8, 5, 7],
		]) {
			terminal.resize(96, height);
			await terminal.waitForRender(tui);
			assert.deepEqual(borders(), [1, bottom]);
			assert.match(rows()[1] ?? "", new RegExp(`↑ ${hidden} more`));
		}

		terminal.resize(40, 6);
		terminal.sendInput("\x1b[200~\npasted-1\npasted-2\npasted-3\x1b[201~");
		await terminal.waitForRender(tui);
		assert.deepEqual(borders(), [1, 3]);
		assert.equal(rows()[2], "pasted-3");
		assert.deepEqual(terminal.getCursorPosition(), { x: 8, y: 2 });
		assert.ok(editor.getText().endsWith("\npasted-3"));
	});

	await it("uses the painted viewport for arrows, paging, wheel, clicks, and drag-to-copy", async (t) => {
		const terminal = new VirtualTerminal(64, 8);
		const copied: string[] = [];
		const { tui, editor, rows, borders } = mountDock(terminal, (ui) => new Editor(ui, theme), copied);
		t.after(() => tui.stop({ preserveScreen: true }));
		await terminal.waitForRender(tui);
		assert.deepEqual(borders(), [1, 5]);
		assert.deepEqual(rows().slice(2, 5), ["row-8", "row-9", "row-10"]);

		terminal.sendInput("\x1b[A");
		terminal.sendInput("\x1b[A");
		await terminal.waitForRender(tui);
		assert.equal(editor.getCursor().line, 7);
		assert.deepEqual(rows().slice(2, 5), ["row-8", "row-9", "row-10"]);

		terminal.sendInput("\x1b[5;5~");
		await terminal.waitForRender(tui);
		assert.equal(editor.getCursor().line, 4);
		assert.match(rows()[1] ?? "", /↑ 4 more/);
		assert.match(rows()[5] ?? "", /↓ 3 more/);

		terminal.sendInput("\x1b[<65;4;3M");
		await terminal.waitForRender(tui);
		assert.deepEqual(rows().slice(2, 5), ["row-6", "row-7", "row-8"]);
		terminal.sendInput("\x1b[<0;4;4M");
		terminal.sendInput("\x1b[<0;4;4m");
		await terminal.waitForRender(tui);
		assert.deepEqual(editor.getCursor(), { line: 6, col: 3 });

		terminal.sendInput("\x1b[<0;1;4M");
		terminal.sendInput("\x1b[<32;5;4M");
		terminal.sendInput("\x1b[<0;5;4m");
		assert.equal(await tui.copyActiveSelectionToClipboard(), true);
		assert.deepEqual(copied, ["row-7"]);
	});

	class StatusEditor extends Editor {
		override render(width: number): string[] {
			const lines = super.render(width);
			lines[0] = this.borderColor(stripVTControlCharacters(lines[0] ?? "").replace(/^─{12}/, "── Working ─"));
			return lines;
		}
	}

	class TallEditor extends Editor {
		protected override renderTopBorder(width: number, hiddenLineCount: number): string {
			const border = stripVTControlCharacters(super.renderTopBorder(width, hiddenLineCount));
			return this.borderColor(border.replace(/^─{12}/, "── Draft ───"));
		}

		override render(width: number, maxHeight = Infinity): string[] {
			return ["header-banner", ...super.render(width, Math.max(3, maxHeight - 1))];
		}
	}

	for (const { EditorType, expected, status } of [
		{ EditorType: StatusEditor, expected: [1, 5], status: /Working.*↑ 7 more/ },
		{ EditorType: TallEditor, expected: [2, 5], status: /Draft.*↑ 8 more/ },
	]) {
		await it(`preserves ${EditorType.name}'s chrome when allocating fewer rows`, async (t) => {
			const terminal = new VirtualTerminal(64, 8);
			const { tui, rows, borders } = mountDock(terminal, (ui) => new EditorType(ui, theme));
			t.after(() => tui.stop({ preserveScreen: true }));
			await terminal.waitForRender(tui);
			assert.deepEqual(borders(), expected);
			assert.match(rows()[expected[0] ?? 0] ?? "", status);
			if (EditorType === TallEditor) {
				assert.equal(rows()[1], "header-banner");
			}
		});
	}

	await it("paints a bounded slot once at its allocated height without bypassing custom containers", () => {
		const renders: number[] = [];
		const bounded: Component = {
			render: () => ["legacy render"],
			boundedRender: {
				measureHeight: () => 7,
				render: (_width, height) => {
					renders.push(height);
					return Array.from({ length: height }, () => "bounded");
				},
			},
			invalidate: () => {},
		};
		const slot = new Container();
		slot.addChild(bounded);
		const nested = new VStack([new VStack([slot, { component: new Text("footer", 0, 0), shrink: 0 }])]);
		const first = renderLayoutFrame(nested, 12, 5, () => {});
		renderLayoutFrame(nested, 12, 7, () => {}, first.renderCache);
		assert.deepEqual(renders, [4, 6]);

		class Banner extends Container {
			override render(width: number): readonly string[] {
				return ["banner", ...super.render(width)];
			}
		}
		const custom = new Banner();
		custom.addChild(bounded);
		assert.deepEqual(renderLayoutFrame(new VStack([custom]), 12, 2, () => {}).lines, ["banner", "legacy render"]);
		assert.deepEqual(renders, [4, 6]);
	});

	await it("fits both borders in tiny standalone terminals", () => {
		for (const height of [4, 5, 6]) {
			const editor = createEditor(40, height, {}, theme);
			editor.setText(draft);
			const lines = editor.render(40);
			assert.equal(lines.length, height);
			assert.match(stripVTControlCharacters(lines[0] ?? ""), /^─+ ↑ \d+ more ─+$/);
			assert.equal(stripVTControlCharacters(lines.at(-1) ?? ""), "─".repeat(40));
		}
	});
});
