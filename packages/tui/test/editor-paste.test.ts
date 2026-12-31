import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { stripTerminalSequences, visibleWidth } from "../src/utils.ts";
import { applyCompletion, createEditor, flushAutocomplete, pasteText, sendKeys, typeText } from "./editor-fixtures.ts";

await describe("Paste marker atomic behavior", async () => {
	/** Helper: 12-line paste content with a distinguishing tag */
	function bigPaste(tag: string): string {
		return Array.from({ length: 12 }, (_, i) => `${tag}${i}`).join("\n");
	}

	await it("reflows unchanged marker text when setText clears its paste membership", () => {
		const editor = createEditor();
		editor.setText("prefix ");
		pasteText(editor, "x".repeat(2000));
		const content = () =>
			editor
				.render(26)
				.slice(1, -1)
				.map((line) => stripTerminalSequences(line).trimEnd());
		assert.deepEqual(content(), ["prefix", "[paste #1 2000 chars]"]);
		editor.setText("prefix [paste #1 2000 chars]");
		assert.deepEqual(content(), ["prefix [paste #1 2000", "chars]"]);
	});

	const twelveLineMarker = "[paste #1 +12 lines]";
	for (const [direction, keys, columns] of [
		[
			"right",
			["\x01", "\x1b[C", "\x1b[C", "\x1b[C"],
			[0, 1, 1 + twelveLineMarker.length, 2 + twelveLineMarker.length],
		],
		["left", ["\x1b[D", "\x1b[D", "\x1b[D"], [1 + twelveLineMarker.length, 1, 0]],
	] as const) {
		await it(`moves ${direction} across a paste marker as one unit`, () => {
			const editor = createEditor();
			editor.setText("A");
			pasteText(editor, bigPaste("text"));
			editor.handleInput("B");
			assert.equal(editor.getText(), `A${twelveLineMarker}B`);
			for (const [index, key] of keys.entries()) {
				editor.handleInput(key);
				assert.equal(editor.getCursor().col, columns[index]);
			}
		});
	}

	for (const [action, keys] of [
		["Backspace", ["\x1b[D", "\x7f"]],
		["Delete", ["\x01", "\x1b[C", "\x1b[3~"]],
	] as const) {
		await it(`deletes a whole paste marker with ${action}`, () => {
			const editor = createEditor();
			editor.setText("A");
			pasteText(editor, bigPaste("text"));
			editor.handleInput("B");

			sendKeys(editor, ...keys);
			assert.equal(editor.getText(), "AB");
			assert.deepEqual(editor.getCursor(), { line: 0, col: 1 });
		});
	}

	await it("treats paste marker as single unit for word movement", () => {
		const editor = createEditor();
		editor.handleInput("X");
		editor.handleInput(" ");
		pasteText(editor, bigPaste("text"));
		editor.handleInput(" ");
		editor.handleInput("Y");
		// Text: "X [paste #1 +20 lines] Y"

		const text = editor.getText();
		const marker = text.match(/\[paste #\d+ \+\d+ lines\]/)?.[0];
		assert.ok(marker !== undefined);

		// Go to start
		editor.handleInput("\x01"); // Ctrl+A

		// Ctrl+Right: skip "X"
		editor.handleInput("\x1b[1;5C");
		assert.deepEqual(editor.getCursor(), { line: 0, col: 1 });

		// Ctrl+Right: skip whitespace + marker (marker treated as single non-ws, non-punct unit)
		editor.handleInput("\x1b[1;5C");
		assert.deepEqual(editor.getCursor(), { line: 0, col: 2 + marker.length });
	});

	await it("undo after paste marker deletion restores the paste registry", () => {
		const editor = createEditor();
		let submitted = "";
		editor.onSubmit = (t) => {
			submitted = t;
		};

		const paste = bigPaste("alpha");
		pasteText(editor, paste);
		editor.handleInput("\x7f"); // delete the marker
		editor.handleInput("\x1b[45;5u"); // undo: restores marker text and registry
		editor.handleInput("\r");
		assert.equal(submitted, paste);
	});

	await it("undo after deleting the first of two paste markers restores both registry entries", () => {
		const editor = createEditor();
		let submitted = "";
		editor.onSubmit = (t) => {
			submitted = t;
		};

		const pasteA = bigPaste("alpha");
		const pasteB = bigPaste("beta");
		pasteText(editor, pasteA); // #1 = A
		pasteText(editor, pasteB); // #2 = B, cursor at end
		editor.handleInput("\x01"); // Ctrl+A
		editor.handleInput("\x1b[C"); // right over marker #1
		editor.handleInput("\x7f"); // delete marker #1, renumbers #2 -> #1
		editor.handleInput("\x1b[45;5u"); // undo
		editor.handleInput("\r");
		assert.equal(submitted, pasteA + pasteB);
	});

	await it("renumbers the paste registry in ascending id order when markers are out of order in text", () => {
		const editor = createEditor();
		let submitted = "";
		editor.onSubmit = (t) => {
			submitted = t;
		};

		const pasteA = bigPaste("alpha");
		const pasteB = bigPaste("beta");
		const pasteC = bigPaste("gamma");
		pasteText(editor, pasteA); // #1 = A
		editor.handleInput("\x01"); // Ctrl+A
		pasteText(editor, pasteB); // #2 = B, text: [#2][#1]
		editor.handleInput("\x01"); // Ctrl+A
		pasteText(editor, pasteC); // #3 = C, text: [#3][#2][#1]
		editor.handleInput("\x05"); // Ctrl+E
		editor.handleInput("\x7f"); // delete marker #1, renumber #3 -> #2 and #2 -> #1
		editor.handleInput("\r");
		assert.equal(submitted, pasteC + pasteB);
	});

	// Regression test for #11923
	await it("renumbers short paste markers without a size suffix", () => {
		const editor = createEditor();
		let submitted = "";
		editor.onSubmit = (t) => {
			submitted = t;
		};

		const pasteA = bigPaste("alpha");
		const pasteB = bigPaste("beta");
		pasteText(editor, pasteA); // #1 = A
		pasteText(editor, pasteB); // #2 = B
		editor.handleInput("\x15"); // Ctrl+U clears the line, registry stays
		typeText(editor, "[paste #1][paste #2]");
		editor.handleInput("\x1b[D"); // left over marker #2
		editor.handleInput("\x7f"); // delete marker #1, renumber #2 -> #1
		assert.equal(editor.getText(), "[paste #1]");
		editor.handleInput("\r");
		assert.equal(submitted, pasteB);
	});

	await it("undo after setText restores paste markers and registry", () => {
		const editor = createEditor();
		let submitted = "";
		editor.onSubmit = (t) => {
			submitted = t;
		};

		const paste = bigPaste("alpha");
		pasteText(editor, paste);
		editor.setText("replacement");
		editor.handleInput("\x1b[45;5u"); // undo
		editor.handleInput("\r");
		assert.equal(submitted, paste);
	});

	await it("does not expand a literal marker from a new prefix into an unrelated paste", () => {
		const editor = createEditor();
		const paste = bigPaste("draft");
		pasteText(editor, paste);
		const marker = editor.getText();
		editor.insertTextAt(0, `literal ${marker}\n`);
		assert.equal(editor.getExpandedText(), `literal ${marker}\n${paste}`);
		editor.handleInput("\x1b[45;5u");
		assert.equal(editor.getText(), marker);
		assert.equal(editor.getExpandedText(), paste);
	});

	await it("keeps literal markers in a quote intact when pasting, removing and submitting corrections", () => {
		const editor = createEditor();
		const quote = "Replying to:\n> [paste #1] and [paste #3 +12 lines]\n\n";
		const first = `${bigPaste("first")}\nSee [paste #4]`;
		const second = bigPaste("second");
		editor.setText(quote);
		pasteText(editor, first);
		assert.equal(editor.getExpandedText(), quote + first);
		editor.handleInput("\x1b[45;5u");
		assert.equal(editor.getText(), quote);
		pasteText(editor, first);
		pasteText(editor, second);
		assert.equal(editor.getExpandedText(), quote + first + second);
		editor.handleInput("\x1b[D");
		editor.handleInput("\x7f");
		assert.equal(editor.getExpandedText(), quote + second);
		let submitted = "";
		editor.onSubmit = (text) => {
			submitted = text;
		};
		editor.handleInput("\r");
		assert.equal(submitted, quote + second);
	});

	await it("keeps the cursor after a marker that shrinks when literal IDs are skipped", () => {
		const editor = createEditor();
		const quote = Array.from({ length: 8 }, (_, i) => `[paste #${i + 2}]`).join(" ");
		editor.setText(`${quote}\n`);
		pasteText(editor, bigPaste("first"));
		editor.handleInput("\x01");
		pasteText(editor, bigPaste("second")); // #10 before #1
		editor.handleInput("\x05");
		editor.handleInput("\x7f");
		editor.handleInput("!");
		assert.equal(editor.getExpandedText(), `${quote}\n${bigPaste("second")}!`);
	});

	await it("handles multiple paste markers in same line", () => {
		const editor = createEditor();
		pasteText(editor, bigPaste("text"));
		editor.handleInput(" ");
		pasteText(editor, bigPaste("text"));

		const text = editor.getText();
		const markers = [...text.matchAll(/\[paste #\d+ \+\d+ lines\]/g)];
		const [first, second] = markers;
		assert.equal(markers.length, 2);

		// Go to start
		editor.handleInput("\x01");

		// Right arrow: should skip first marker atomically
		editor.handleInput("\x1b[C");
		assert.deepEqual(editor.getCursor(), { line: 0, col: first[0].length });

		// Right arrow: past space
		editor.handleInput("\x1b[C");
		assert.deepEqual(editor.getCursor(), { line: 0, col: first[0].length + 1 });

		// Right arrow: should skip second marker atomically
		editor.handleInput("\x1b[C");
		assert.deepEqual(editor.getCursor(), {
			line: 0,
			col: first[0].length + 1 + second[0].length,
		});
	});

	await it("does not treat manually typed marker-like text as atomic (no valid paste ID)", () => {
		const editor = createEditor();
		// Type text that matches the pattern but was typed manually (no paste entry)
		const fakeMarker = "[paste #99 +5 lines]";
		typeText(editor, fakeMarker);

		assert.equal(editor.getText(), fakeMarker);

		// No paste with ID 99 exists, so the marker is NOT treated atomically.
		// Right arrow should move one grapheme at a time.
		editor.handleInput("\x01"); // Ctrl+A
		editor.handleInput("\x1b[C"); // Right
		assert.deepEqual(editor.getCursor(), { line: 0, col: 1 }); // Just past "["
	});

	await it("does not crash when paste marker is wider than terminal width", () => {
		// Reproduce: terminal width 8, paste marker "[paste #1 +47 lines]" (21 chars)
		const editor = createEditor();
		const bigContent = "line\n".repeat(47).trimEnd();
		pasteText(editor, bigContent);

		const text = editor.getText();
		const marker = text.match(/\[paste #\d+ \+\d+ lines\]/);
		assert.ok(marker, "paste marker should be created");
		assert.ok(visibleWidth(marker[0]) > 8, "marker should be wider than render width");

		// Render at very narrow width - should not throw
		const lines = editor.render(8);
		// Every rendered line must fit within the width (marker is split)
		for (const line of lines) {
			assert.ok(
				visibleWidth(line) <= 8,
				`line exceeds width 8: visible=${visibleWidth(line)} text=${JSON.stringify(line)}`,
			);
		}
	});

	await it("does not crash when text + paste marker exceeds terminal width with cursor on marker", () => {
		// Reproduce: terminal width 54, text "b".repeat(35) + "[paste #1 +27 lines]" + "bbbb"
		// Cursor lands on the paste marker after word-wrap, causing the rendered line
		// to be 55 visible chars (1 over the width).
		const editor = createEditor();

		// Type 35 'b' characters
		for (let i = 0; i < 35; i++) {
			editor.handleInput("b");
		}

		// Paste 27 lines
		const bigContent = "line\n".repeat(27).trimEnd();
		pasteText(editor, bigContent);

		// Type a few more characters
		for (let i = 0; i < 4; i++) {
			editor.handleInput("b");
		}

		// Move cursor left to land on the paste marker
		editor.handleInput("\x1b[D"); // past last 'b'
		editor.handleInput("\x1b[D"); // past last 'b'
		editor.handleInput("\x1b[D"); // past last 'b'
		editor.handleInput("\x1b[D"); // past last 'b'
		editor.handleInput("\x1b[D"); // now on the paste marker

		// Render at width 54 - should not throw
		const renderWidth = 54;
		const lines = editor.render(renderWidth);
		for (const line of lines) {
			assert.ok(
				visibleWidth(line) <= renderWidth,
				`line exceeds width ${renderWidth}: visible=${visibleWidth(line)} text=${JSON.stringify(line)}`,
			);
		}
	});

	await it("wordWrapLine re-checks overflow after backtracking to wrap opportunity", () => {
		// Reproduce crash #2: " " + "b".repeat(35) + atomic_marker(20 chars) + "bbbb"
		// layoutWidth=53. After wrapping at the space, the remaining 35 b's + marker = 55
		// must trigger a second force-break instead of silently overflowing.
		const editor = createEditor();

		// Type a space, then 35 b's
		editor.handleInput(" ");
		for (let i = 0; i < 35; i++) {
			editor.handleInput("b");
		}

		// Paste 27 lines to create marker
		const bigContent = "line\n".repeat(27).trimEnd();
		pasteText(editor, bigContent);

		// Type trailing chars
		for (let i = 0; i < 4; i++) {
			editor.handleInput("b");
		}

		// Render at width 54 (contentWidth=54, layoutWidth=53 with paddingX=0)
		const renderWidth = 54;
		const lines = editor.render(renderWidth);
		for (const line of lines) {
			assert.ok(
				visibleWidth(line) <= renderWidth,
				`line exceeds width ${renderWidth}: visible=${visibleWidth(line)} text=${JSON.stringify(line)}`,
			);
		}
	});

	await it("snaps to the paste marker start when navigating down into it", () => {
		const editor = createEditor();

		// Line 0: long enough text to establish a sticky column
		editor.setText("12345678901234567890\n\nhello ");

		// Create a large paste to get a marker
		const bigContent = "x".repeat(2000);
		pasteText(editor, bigContent);
		editor.render(80);

		// Line 0: "12345678901234567890"
		// Line 1: "" (empty)
		// Line 2: "hello [paste #1 2000 chars]"
		//         marker starts at col 6

		// Navigate to line 0, col 10
		editor.handleInput("\x1b[A"); // Up to line 1
		editor.handleInput("\x1b[A"); // Up to line 0
		editor.handleInput("\x01"); // Ctrl+A (start of line)
		for (let i = 0; i < 10; i++) {
			editor.handleInput("\x1b[C");
		} // Right 10
		assert.deepEqual(editor.getCursor(), { line: 0, col: 10 });

		// Down to empty line
		editor.handleInput("\x1b[B");
		assert.deepEqual(editor.getCursor(), { line: 1, col: 0 });

		// Down to paste marker line - sticky col 10 falls inside marker (starts at col 6).
		// Cursor should snap to start of marker (col 6), not end (col 6 + marker.length).
		editor.handleInput("\x1b[B");
		assert.deepEqual(editor.getCursor(), { line: 2, col: 6 });
	});

	await it("preserves sticky column when navigating through paste marker line", () => {
		const editor = createEditor(30, 24);

		// Build:
		// Line 0: "1234567890123456" (16 chars)
		// Line 1: "" (empty)
		// Line 2: "[paste #1 2000 chars]" (22 chars, paste marker)
		// Line 3: "" (empty)
		// Line 4: "abcdefghijklmnop" (16 chars)
		typeText(editor, "1234567890123456");
		editor.handleInput("\n");
		editor.handleInput("\n");
		pasteText(editor, "x".repeat(2000));
		editor.handleInput("\n");
		editor.handleInput("\n");
		typeText(editor, "abcdefghijklmnop");
		editor.render(30);

		// Navigate to line 0, col 10
		for (let i = 0; i < 4; i++) {
			editor.handleInput("\x1b[A");
		} // Up to line 0
		editor.handleInput("\x01"); // Ctrl+A
		for (let i = 0; i < 10; i++) {
			editor.handleInput("\x1b[C");
		}
		assert.deepEqual(editor.getCursor(), { line: 0, col: 10 });

		// Down to empty line - sticky col 10 established
		editor.handleInput("\x1b[B");
		assert.deepEqual(editor.getCursor(), { line: 1, col: 0 });

		// Down to paste marker - cursor snapped to col 0 (start of marker)
		editor.handleInput("\x1b[B");
		assert.deepEqual(editor.getCursor(), { line: 2, col: 0 });

		// Down to empty line
		editor.handleInput("\x1b[B");
		assert.deepEqual(editor.getCursor(), { line: 3, col: 0 });

		// Down to last line - should restore sticky col 10
		editor.handleInput("\x1b[B");
		assert.deepEqual(editor.getCursor(), { line: 4, col: 10 });
	});

	await it("does not get stuck moving down from a multi-visual-line paste marker", () => {
		const editor = createEditor(20, 24);

		// Build:
		// Logical line 0: "abcdefgh" + marker(21 chars) + "ijklmnopqr"
		// Logical line 1: "123456789012345678"
		//
		// Marker "[paste #1 +100 lines]" (21 chars) is wider than the
		// terminal (20). Word-wrap splits at the space before "lines",
		// producing:
		//   VL1: abcdefgh              (startCol 0,  len 8)
		//   VL2: [paste #1 +100        (startCol 8,  len 15) <- marker head
		//   VL3: lines]ijklmnopqr      (startCol 23, len 16) <- marker tail + content
		//   VL4: 123456789012345678    (line 1)
		//
		// On VL3 the marker tail "lines]" occupies visual cols 0-5.
		// Content ("i") starts at visual col 6 = logical col 29.
		typeText(editor, "abcdefgh");
		const bigContent = "line\n".repeat(100).trimEnd();
		pasteText(editor, bigContent);
		typeText(editor, "ijklmnopqr");
		editor.handleInput("\n");
		typeText(editor, "123456789012345678");
		editor.render(20);

		const text = editor.getText();
		const markerMatch = text.match(/\[paste #\d+ \+\d+ lines]/);
		assert.ok(markerMatch, "paste marker should be created");
		const markerLen = markerMatch[0].length; // 21
		assert.ok(markerLen > 20, "marker should be wider than terminal");
		const markerStart = 8;
		const markerEnd = markerStart + markerLen; // 29

		// Navigate to line 0, col 6 (on "g"). Preferred col 6 is past the
		// marker tail on VL3, so the cursor should land on content ("i" at
		// col 29) without snapping back.
		editor.handleInput("\x1b[A"); // Up to line 0
		editor.handleInput("\x01"); // Ctrl+A (start of line)
		for (let i = 0; i < 6; i++) {
			editor.handleInput("\x1b[C");
		} // Right to col 6
		assert.deepEqual(editor.getCursor(), { line: 0, col: 6 });

		// Down: cursor lands on paste marker start
		editor.handleInput("\x1b[B");
		assert.deepEqual(editor.getCursor(), { line: 0, col: markerStart });

		// Down again: preferred col 6 lands at VL3 col 29 ("i"), which is
		// past the marker. Cursor stays on line 0.
		editor.handleInput("\x1b[B");
		assert.equal(editor.getCursor().line, 0);
		assert.equal(editor.getCursor().col, markerEnd); // col 29 = "i"

		// Up: back to paste marker
		editor.handleInput("\x1b[A");
		assert.deepEqual(editor.getCursor(), { line: 0, col: markerStart });

		// Up again: back to col 6 ("g")
		editor.handleInput("\x1b[A");
		assert.deepEqual(editor.getCursor(), { line: 0, col: 6 });
	});

	await it("skips marker continuation VLs when preferred col falls in marker tail", () => {
		const editor = createEditor(20, 24);

		// Same layout. Start at col 3 ("d"). Preferred col 3 maps to VL3
		// visual col 3 which is inside the "lines]" marker tail.
		// moveToVisualLine detects the continuation VL and skips to VL4
		// (line 1).
		//   VL1: abcdefgh              (startCol 0,  len 8)
		//   VL2: [paste #1 +100        (startCol 8,  len 15) <- marker head
		//   VL3: lines]ijklmnopqr      (startCol 23, len 16) <- marker tail + content
		//   VL4: 123456789012345678    (line 1)
		typeText(editor, "abcdefgh");
		const bigContent = "line\n".repeat(100).trimEnd();
		pasteText(editor, bigContent);
		typeText(editor, "ijklmnopqr");
		editor.handleInput("\n");
		typeText(editor, "123456789012345678");
		editor.render(20);

		// Navigate to line 0, col 3 (on "d")
		editor.handleInput("\x1b[A"); // Up to line 0
		editor.handleInput("\x01"); // Ctrl+A
		for (let i = 0; i < 3; i++) {
			editor.handleInput("\x1b[C");
		}
		assert.deepEqual(editor.getCursor(), { line: 0, col: 3 });

		// Down: marker
		editor.handleInput("\x1b[B");
		assert.equal(editor.getCursor().col, 8);

		// Down: skips VL3 (col 3 in marker tail) and lands on line 1
		editor.handleInput("\x1b[B");
		assert.deepEqual(editor.getCursor(), { line: 1, col: 3 });

		// Round-trip back
		editor.handleInput("\x1b[A");
		assert.equal(editor.getCursor().col, 8); // marker
		editor.handleInput("\x1b[A");
		assert.deepEqual(editor.getCursor(), { line: 0, col: 3 });
	});

	await it("expands and submits replacement metacharacters in large pastes literally", () => {
		const editor = createEditor();
		const pastedText = [
			"line 1",
			"line 2",
			"line 3",
			"line 4",
			"line 5",
			"line 6",
			"line 7",
			"line 8",
			"line 9",
			"line 10",
			"tokens $1 $2 $& $$ $` $' end",
		].join("\n");
		let submitted = "";
		editor.onSubmit = (text) => {
			submitted = text;
		};

		pasteText(editor, pastedText);
		assert.match(editor.getText(), /\[paste #\d+ \+\d+ lines\]/);
		assert.equal(editor.getExpandedText(), pastedText);
		editor.handleInput("\r");

		assert.equal(submitted, pastedText);
	});
});

await describe("Bracketed paste input", async () => {
	await it("does not trigger autocomplete during single-line paste", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const editor = createEditor();
		let suggestionCalls = 0;

		editor.setAutocompleteProvider({
			getSuggestions: async () => {
				suggestionCalls += 1;
				return null;
			},
			applyCompletion,
		});
		editor.handleInput("\x1b[200~look at @node_modules/react/index.js please\x1b[201~");

		t.mock.timers.runAll();
		await flushAutocomplete();
		assert.equal(editor.getText(), "look at @node_modules/react/index.js please");
		assert.equal(suggestionCalls, 0);
		assert.equal(editor.isShowingAutocomplete(), false);
	});

	await it("decodes CSI-u Ctrl+letter sequences inside bracketed paste (tmux popup)", () => {
		const editor = createEditor();

		// tmux popups with extended-keys-format=csi-u re-encode \n in pastes as
		// \x1b[106;5u (Ctrl+J). Without decoding, the per-char filter strips ESC
		// and leaks "[106;5u" between lines. See issue #3599.
		editor.handleInput("\x1b[200~line1\x1b[106;5uline2\x1b[106;5uline3\x1b[201~");
		assert.equal(editor.getText(), "line1\nline2\nline3");
	});

	await it("filters DEL and C1 control characters in bracketed paste", () => {
		const editor = createEditor();
		editor.handleInput("\x1b[200~hi\x7fthere\x80\x9b31m\x9f\nnext😀漢\x1b[201~");
		assert.equal(editor.getText(), "hithere31m\nnext😀漢");
	});
});
