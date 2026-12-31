import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { getKeybindings, KeybindingsManager, setKeybindings, TUI_KEYBINDINGS } from "../src/keybindings.ts";
import { createEditor, typeText } from "./editor-fixtures.ts";

await describe("Prompt history navigation", async () => {
	await it("does nothing on Up arrow when history is empty", () => {
		const editor = createEditor();

		editor.handleInput("\x1b[A"); // Up arrow

		assert.equal(editor.getText(), "");
	});

	await it("shows most recent history entry on Up arrow when editor is empty", () => {
		const editor = createEditor();

		editor.addToHistory("first prompt");
		editor.addToHistory("second prompt");

		editor.handleInput("\x1b[A"); // Up arrow

		assert.equal(editor.getText(), "second prompt");
	});

	await it("cycles through history entries on repeated Up arrow", () => {
		const editor = createEditor();

		editor.addToHistory("first");
		editor.addToHistory("second");
		editor.addToHistory("third");

		editor.handleInput("\x1b[A"); // Up - shows "third"
		assert.equal(editor.getText(), "third");

		editor.handleInput("\x1b[A"); // Up - shows "second"
		assert.equal(editor.getText(), "second");

		editor.handleInput("\x1b[A"); // Up - shows "first"
		assert.equal(editor.getText(), "first");

		editor.handleInput("\x1b[A"); // Up - stays at "first" (oldest)
		assert.equal(editor.getText(), "first");
	});

	await it("jumps to start before entering history from a non-empty draft", () => {
		const editor = createEditor();

		editor.addToHistory("prompt");
		editor.setText("draft");
		editor.handleInput("\x1b[D");
		editor.handleInput("\x1b[D");

		editor.handleInput("\x1b[A"); // Up - jumps to start before history browsing
		assert.equal(editor.getText(), "draft");
		assert.deepEqual(editor.getCursor(), { line: 0, col: 0 });

		editor.handleInput("\x1b[A"); // Up at start - shows "prompt"
		assert.equal(editor.getText(), "prompt");

		editor.handleInput("\x1b[B"); // Down - restores draft
		assert.equal(editor.getText(), "draft");
		assert.deepEqual(editor.getCursor(), { line: 0, col: 0 });
	});

	await it("navigates forward through history with Down arrow", () => {
		const editor = createEditor();

		editor.addToHistory("first");
		editor.addToHistory("second");
		editor.addToHistory("third");
		editor.setText("draft");

		// Go to oldest
		editor.handleInput("\x1b[A"); // start of draft
		editor.handleInput("\x1b[A"); // third
		editor.handleInput("\x1b[A"); // second
		editor.handleInput("\x1b[A"); // first

		// Navigate back
		editor.handleInput("\x1b[B"); // second
		assert.equal(editor.getText(), "second");

		editor.handleInput("\x1b[B"); // third
		assert.equal(editor.getText(), "third");

		editor.handleInput("\x1b[B"); // draft
		assert.equal(editor.getText(), "draft");
	});

	await it("exits history mode when typing a character", () => {
		const editor = createEditor();

		editor.addToHistory("old prompt");

		editor.handleInput("\x1b[A"); // Up - shows "old prompt"
		editor.handleInput("x"); // Type a character - exits history mode

		assert.equal(editor.getText(), "xold prompt");
	});

	await it("exits history mode on setText", () => {
		const editor = createEditor();

		editor.addToHistory("first");
		editor.addToHistory("second");

		editor.handleInput("\x1b[A"); // Up - shows "second"
		editor.setText(""); // External clear

		// Up should start fresh from most recent
		editor.handleInput("\x1b[A");
		assert.equal(editor.getText(), "second");
	});

	await it("does not add empty strings to history", () => {
		const editor = createEditor();

		editor.addToHistory("");
		editor.addToHistory("   ");
		editor.addToHistory("valid");

		editor.handleInput("\x1b[A");
		assert.equal(editor.getText(), "valid");

		// Should not have more entries
		editor.handleInput("\x1b[A");
		assert.equal(editor.getText(), "valid");
	});

	await it("does not add consecutive duplicates to history", () => {
		const editor = createEditor();

		editor.addToHistory("same");
		editor.addToHistory("same");
		editor.addToHistory("same");

		editor.handleInput("\x1b[A"); // "same"
		assert.equal(editor.getText(), "same");

		editor.handleInput("\x1b[A"); // stays at "same" (only one entry)
		assert.equal(editor.getText(), "same");
	});

	await it("moves a non-consecutive duplicate to the most recent position", () => {
		const editor = createEditor();

		editor.addToHistory("first");
		editor.addToHistory("second");
		editor.addToHistory("first");

		editor.handleInput("\x1b[A"); // "first"
		assert.equal(editor.getText(), "first");

		editor.handleInput("\x1b[A"); // "second"
		assert.equal(editor.getText(), "second");

		editor.handleInput("\x1b[A"); // stays at "second" (no older entry)
		assert.equal(editor.getText(), "second");
	});

	// #12279: re-rendering a session branch re-adds its prompts on every tree navigation.
	await it("does not grow when the same prompts are re-added", () => {
		const editor = createEditor();
		const browse = (count: number) =>
			Array.from({ length: count }, () => {
				editor.handleInput("\x1b[A");
				return editor.getText();
			});

		for (const prompt of ["p1", "p2", "p3", "p4", "p5"]) editor.addToHistory(prompt);
		// Navigating back to p4 re-renders the branch p1..p3.
		for (const prompt of ["p1", "p2", "p3"]) editor.addToHistory(prompt);

		assert.deepEqual(browse(6), ["p3", "p2", "p1", "p5", "p4", "p4"]);
	});

	await it("uses cursor movement instead of history when editor has content", () => {
		const editor = createEditor();

		editor.addToHistory("history item");
		editor.setText("line1\nline2");

		// Cursor is at end of line2, Up should move to line1
		editor.handleInput("\x1b[A"); // Up - cursor movement

		// Insert character to verify cursor position
		editor.handleInput("X");

		// X should be inserted in line1, not replace with history
		assert.equal(editor.getText(), "line1X\nline2");
	});

	await it("limits history to 100 entries", () => {
		const editor = createEditor();

		// Add 105 entries
		for (let i = 0; i < 105; i++) {
			editor.addToHistory(`prompt ${i}`);
		}

		// Navigate to oldest
		for (let i = 0; i < 100; i++) {
			editor.handleInput("\x1b[A");
		}

		// Should be at entry 5 (oldest kept), not entry 0
		assert.equal(editor.getText(), "prompt 5");

		// One more Up should not change anything
		editor.handleInput("\x1b[A");
		assert.equal(editor.getText(), "prompt 5");
	});

	await it("places cursor at start after browsing history upward", () => {
		const editor = createEditor();

		editor.addToHistory("older entry");
		editor.addToHistory("line1\nline2\nline3");

		editor.handleInput("\x1b[A"); // Up - shows multi-line entry at start
		assert.equal(editor.getText(), "line1\nline2\nline3");
		assert.deepEqual(editor.getCursor(), { line: 0, col: 0 });

		editor.handleInput("\x1b[A"); // Up again - immediately navigates to older entry
		assert.equal(editor.getText(), "older entry");
		assert.deepEqual(editor.getCursor(), { line: 0, col: 0 });
	});

	await it("places cursor at end after browsing history downward", () => {
		const editor = createEditor();

		editor.addToHistory("older entry");
		editor.addToHistory("line1\nline2\nline3");
		editor.addToHistory("newer entry");

		editor.handleInput("\x1b[A"); // newer entry
		editor.handleInput("\x1b[A"); // multi-line entry
		editor.handleInput("\x1b[A"); // older entry

		editor.handleInput("\x1b[B"); // Down - shows multi-line entry at end
		assert.equal(editor.getText(), "line1\nline2\nline3");
		assert.deepEqual(editor.getCursor(), { line: 2, col: 5 });

		editor.handleInput("\x1b[B"); // Down again - immediately navigates to newer entry
		assert.equal(editor.getText(), "newer entry");
	});

	await it("allows opposite-direction cursor movement within multi-line history entry", () => {
		const editor = createEditor();

		editor.addToHistory("line1\nline2\nline3");

		editor.handleInput("\x1b[A"); // Up - shows entry at start
		assert.deepEqual(editor.getCursor(), { line: 0, col: 0 });

		editor.handleInput("\x1b[B"); // Down - cursor moves to line2
		assert.equal(editor.getText(), "line1\nline2\nline3");
		assert.deepEqual(editor.getCursor(), { line: 1, col: 0 });

		editor.handleInput("\x1b[A"); // Up - cursor moves back to line1
		assert.equal(editor.getText(), "line1\nline2\nline3");
		assert.deepEqual(editor.getCursor(), { line: 0, col: 0 });
	});
});

await describe("public state accessors", async () => {
	await it("returns cursor position", () => {
		const editor = createEditor();

		assert.deepEqual(editor.getCursor(), { line: 0, col: 0 });

		typeText(editor, "abc");

		assert.deepEqual(editor.getCursor(), { line: 0, col: 3 });

		editor.handleInput("\x1b[D"); // Left
		assert.deepEqual(editor.getCursor(), { line: 0, col: 2 });
	});

	await it("returns lines as a defensive copy", () => {
		const editor = createEditor();
		editor.setText("a\nb");

		const lines = editor.getLines();
		assert.deepEqual(lines, ["a", "b"]);

		lines[0] = "mutated";
		assert.deepEqual(editor.getLines(), ["a", "b"]);
	});
});

await describe("Backslash+Enter newline workaround", async () => {
	await it("inserts backslash immediately (no buffering)", () => {
		const editor = createEditor();

		editor.handleInput("\\");

		// Backslash should be visible immediately, not buffered
		assert.equal(editor.getText(), "\\");
	});

	await it("converts standalone backslash to newline on Enter", () => {
		const editor = createEditor();

		editor.handleInput("\\");
		editor.handleInput("\r");

		assert.equal(editor.getText(), "\n");
	});

	await it("inserts backslash normally when followed by other characters", () => {
		const editor = createEditor();

		editor.handleInput("\\");
		editor.handleInput("x");

		assert.equal(editor.getText(), "\\x");
	});

	await it("does not trigger newline when backslash is not immediately before cursor", () => {
		const editor = createEditor();
		let submitted = false;

		editor.onSubmit = () => {
			submitted = true;
		};

		editor.handleInput("\\");
		editor.handleInput("x");
		editor.handleInput("\r");

		// Should submit, not insert newline (backslash not at cursor)
		assert.equal(submitted, true);
	});

	await it("only removes one backslash when multiple are present", () => {
		const editor = createEditor();

		editor.handleInput("\\");
		editor.handleInput("\\");
		editor.handleInput("\\");
		assert.equal(editor.getText(), "\\\\\\");

		editor.handleInput("\r");
		// Only the last backslash is removed, newline inserted
		assert.equal(editor.getText(), "\\\\\n");
	});
});

await describe("Kitty CSI-u handling", async () => {
	await it("ignores printable CSI-u sequences with unsupported modifiers", () => {
		const editor = createEditor();

		editor.handleInput("\x1b[99;9u");

		assert.equal(editor.getText(), "");
	});

	await it("inserts shifted CSI-u letters as text", () => {
		const editor = createEditor();

		editor.handleInput("\x1b[69;2u");

		assert.equal(editor.getText(), "E");
	});

	await it("inserts shifted xterm modifyOtherKeys letters as text", () => {
		const editor = createEditor();

		editor.handleInput("\x1b[27;2;69~");

		assert.equal(editor.getText(), "E");
	});
});

await describe("Unicode text editing behavior", async () => {
	await it("keeps sliced grapheme context after inserting a regional indicator", () => {
		for (const [keys, expected] of [
			[["\x1b[C", "x"], "🇩🇦🇧x🇨"],
			[["\x1b[3~"], "🇩🇨"],
			[["\x7f"], "🇦🇧🇨"],
			[["\x1b[D", "x"], "x🇩🇦🇧🇨"],
		] as const) {
			const editor = createEditor();
			editor.setText("🇦🇧🇨");
			editor.handleInput("\x01");
			editor.handleInput("🇩");
			for (const key of keys) editor.handleInput(key);
			assert.equal(editor.getText(), expected);
		}
	});

	await it("inserts mixed ASCII, umlauts, and emojis as literal text", () => {
		const editor = createEditor();

		typeText(editor, "Hello ");
		editor.handleInput("ä");
		editor.handleInput("ö");
		editor.handleInput("ü");
		editor.handleInput(" ");
		editor.handleInput("😀");

		const text = editor.getText();
		assert.equal(text, "Hello äöü 😀");
	});

	await it("deletes single-code-unit unicode characters (umlauts) with Backspace", () => {
		const editor = createEditor();

		editor.handleInput("ä");
		editor.handleInput("ö");
		editor.handleInput("ü");

		// Delete the last character (ü)
		editor.handleInput("\x7f"); // Backspace

		const text = editor.getText();
		assert.equal(text, "äö");
	});

	await it("deletes multi-code-unit emojis with single Backspace", () => {
		const editor = createEditor();

		editor.handleInput("😀");
		editor.handleInput("👍");

		// Delete the last emoji (👍) - single backspace deletes whole grapheme cluster
		editor.handleInput("\x7f"); // Backspace

		const text = editor.getText();
		assert.equal(text, "😀");
	});

	await it("inserts characters at the correct position after cursor movement over umlauts", () => {
		const editor = createEditor();

		editor.handleInput("ä");
		editor.handleInput("ö");
		editor.handleInput("ü");

		// Move cursor left twice
		editor.handleInput("\x1b[D"); // Left arrow
		editor.handleInput("\x1b[D"); // Left arrow

		// Insert 'x' in the middle
		editor.handleInput("x");

		const text = editor.getText();
		assert.equal(text, "äxöü");
	});

	await it("moves cursor across multi-code-unit emojis with single arrow key", () => {
		const editor = createEditor();

		editor.handleInput("😀");
		editor.handleInput("👍");
		editor.handleInput("🎉");

		// Move cursor left over last emoji (🎉) - single arrow moves over whole grapheme
		editor.handleInput("\x1b[D"); // Left arrow

		// Move cursor left over second emoji (👍)
		editor.handleInput("\x1b[D");

		// Insert 'x' between first and second emoji
		editor.handleInput("x");

		const text = editor.getText();
		assert.equal(text, "😀x👍🎉");
	});

	await it("preserves umlauts across line breaks", () => {
		const editor = createEditor();

		editor.handleInput("ä");
		editor.handleInput("ö");
		editor.handleInput("ü");
		editor.handleInput("\n"); // new line
		editor.handleInput("Ä");
		editor.handleInput("Ö");
		editor.handleInput("Ü");

		const text = editor.getText();
		assert.equal(text, "äöü\nÄÖÜ");
	});

	await it("moves cursor to document start on Ctrl+A and inserts at the beginning", () => {
		const editor = createEditor();

		editor.handleInput("a");
		editor.handleInput("b");
		editor.handleInput("\x01"); // Ctrl+A (move to start)
		editor.handleInput("x"); // Insert at start

		const text = editor.getText();
		assert.equal(text, "xab");
	});

	await it("deletes words correctly with Ctrl+W and Alt+Backspace", () => {
		const editor = createEditor();

		// Basic word deletion
		editor.setText("foo bar baz");
		editor.handleInput("\x17"); // Ctrl+W
		assert.equal(editor.getText(), "foo bar ");

		// Trailing whitespace
		editor.setText("foo bar   ");
		editor.handleInput("\x17");
		assert.equal(editor.getText(), "foo ");

		// Punctuation run
		editor.setText("foo bar...");
		editor.handleInput("\x17");
		assert.equal(editor.getText(), "foo bar");

		// ASCII punctuation inside Intl word-like segments preserves old boundaries
		editor.setText("foo.bar");
		editor.handleInput("\x17");
		assert.equal(editor.getText(), "foo.");

		editor.setText("foo:bar");
		editor.handleInput("\x17");
		assert.equal(editor.getText(), "foo:");

		// Delete across multiple lines
		editor.setText("line one\nline two");
		editor.handleInput("\x17");
		assert.equal(editor.getText(), "line one\nline ");

		// Delete empty line (merge)
		editor.setText("line one\n");
		editor.handleInput("\x17");
		assert.equal(editor.getText(), "line one");

		// Grapheme safety (emoji as a word)
		editor.setText("foo 😀😀 bar");
		editor.handleInput("\x17");
		assert.equal(editor.getText(), "foo 😀😀 ");
		editor.handleInput("\x17");
		assert.equal(editor.getText(), "foo ");

		// Alt+Backspace
		editor.setText("foo bar");
		editor.handleInput("\x1b\x7f"); // Alt+Backspace (legacy)
		assert.equal(editor.getText(), "foo ");
	});

	await it("navigates words correctly with Ctrl+Left/Right", () => {
		const editor = createEditor();

		editor.setText("foo bar... baz");
		// Cursor at end

		// Move left over baz
		editor.handleInput("\x1b[1;5D"); // Ctrl+Left
		assert.deepEqual(editor.getCursor(), { line: 0, col: 11 }); // after '...'

		// Move left over punctuation
		editor.handleInput("\x1b[1;5D"); // Ctrl+Left
		assert.deepEqual(editor.getCursor(), { line: 0, col: 7 }); // after 'bar'

		// Move left over bar
		editor.handleInput("\x1b[1;5D"); // Ctrl+Left
		assert.deepEqual(editor.getCursor(), { line: 0, col: 4 }); // after 'foo '

		// Move right over bar
		editor.handleInput("\x1b[1;5C"); // Ctrl+Right
		assert.deepEqual(editor.getCursor(), { line: 0, col: 7 }); // at end of 'bar'

		// Move right over punctuation run
		editor.handleInput("\x1b[1;5C"); // Ctrl+Right
		assert.deepEqual(editor.getCursor(), { line: 0, col: 10 }); // after '...'

		// Move right skips space and lands after baz
		editor.handleInput("\x1b[1;5C"); // Ctrl+Right
		assert.deepEqual(editor.getCursor(), { line: 0, col: 14 }); // end of line

		// Test forward from start with leading whitespace
		editor.setText("   foo bar");
		editor.handleInput("\x01"); // Ctrl+A to go to start
		editor.handleInput("\x1b[1;5C"); // Ctrl+Right
		assert.deepEqual(editor.getCursor(), { line: 0, col: 6 }); // after 'foo'

		// ASCII punctuation inside Intl word-like segments preserves old boundaries
		editor.setText("foo.bar baz");
		editor.handleInput("\x1b[1;5D"); // Ctrl+Left over baz
		assert.deepEqual(editor.getCursor(), { line: 0, col: 8 });
		editor.handleInput("\x1b[1;5D"); // Ctrl+Left over bar
		assert.deepEqual(editor.getCursor(), { line: 0, col: 4 });
		editor.handleInput("\x1b[1;5D"); // Ctrl+Left over .
		assert.deepEqual(editor.getCursor(), { line: 0, col: 3 });

		editor.handleInput("\x01"); // Ctrl+A
		editor.handleInput("\x1b[1;5C"); // Ctrl+Right over foo
		assert.deepEqual(editor.getCursor(), { line: 0, col: 3 });
		editor.handleInput("\x1b[1;5C"); // Ctrl+Right over .
		assert.deepEqual(editor.getCursor(), { line: 0, col: 4 });
		editor.handleInput("\x1b[1;5C"); // Ctrl+Right over bar
		assert.deepEqual(editor.getCursor(), { line: 0, col: 7 });
	});

	await it("stops at fullwidth Chinese punctuation (issue #4972)", () => {
		const editor = createEditor();

		// 你好，世界 = 你好(0-2) ，(2-3) 世界(3-5)
		editor.setText("你好，世界");
		// Cursor at end (col 5)

		// Move left over 世界
		editor.handleInput("\x1b[1;5D"); // Ctrl+Left
		assert.deepEqual(editor.getCursor(), { line: 0, col: 3 }); // after ，

		// Move left over ，
		editor.handleInput("\x1b[1;5D"); // Ctrl+Left
		assert.deepEqual(editor.getCursor(), { line: 0, col: 2 }); // after 你好

		// Move left over 你好
		editor.handleInput("\x1b[1;5D"); // Ctrl+Left
		assert.deepEqual(editor.getCursor(), { line: 0, col: 0 }); // start

		// Move right over 你好
		editor.handleInput("\x1b[1;5C"); // Ctrl+Right
		assert.deepEqual(editor.getCursor(), { line: 0, col: 2 }); // after 你好

		// Move right over ，
		editor.handleInput("\x1b[1;5C"); // Ctrl+Right
		assert.deepEqual(editor.getCursor(), { line: 0, col: 3 }); // after ，

		// Move right over 世界
		editor.handleInput("\x1b[1;5C"); // Ctrl+Right
		assert.deepEqual(editor.getCursor(), { line: 0, col: 5 }); // end
	});

	await it("handles mixed CJK and ASCII word movement", () => {
		const editor = createEditor();

		// "hello你好，world世界" = hello(0-5) 你好(5-7) ，(7-8) world(8-13) 世界(13-15)
		editor.setText("hello你好，world世界");
		// Cursor at end (col 15)

		// Move left over 世界
		editor.handleInput("\x1b[1;5D"); // Ctrl+Left
		assert.deepEqual(editor.getCursor(), { line: 0, col: 13 }); // after 'world'

		// Move left over world
		editor.handleInput("\x1b[1;5D"); // Ctrl+Left
		assert.deepEqual(editor.getCursor(), { line: 0, col: 8 }); // after ，

		// Move left over ，
		editor.handleInput("\x1b[1;5D"); // Ctrl+Left
		assert.deepEqual(editor.getCursor(), { line: 0, col: 7 }); // after 你好

		// Move left over 你好
		editor.handleInput("\x1b[1;5D"); // Ctrl+Left
		assert.deepEqual(editor.getCursor(), { line: 0, col: 5 }); // after 'hello'

		// Move left over hello
		editor.handleInput("\x1b[1;5D"); // Ctrl+Left
		assert.deepEqual(editor.getCursor(), { line: 0, col: 0 }); // start

		// Forward from start
		editor.handleInput("\x1b[1;5C"); // Ctrl+Right
		assert.deepEqual(editor.getCursor(), { line: 0, col: 5 }); // after 'hello'

		editor.handleInput("\x1b[1;5C"); // Ctrl+Right
		assert.deepEqual(editor.getCursor(), { line: 0, col: 7 }); // after 你好

		editor.handleInput("\x1b[1;5C"); // Ctrl+Right
		assert.deepEqual(editor.getCursor(), { line: 0, col: 8 }); // after ，

		editor.handleInput("\x1b[1;5C"); // Ctrl+Right
		assert.deepEqual(editor.getCursor(), { line: 0, col: 13 }); // after 'world'

		editor.handleInput("\x1b[1;5C"); // Ctrl+Right
		assert.deepEqual(editor.getCursor(), { line: 0, col: 15 }); // end
	});
});

await describe("Character jump (Ctrl+])", async () => {
	await it("jumps forward to first occurrence of character on same line", () => {
		const editor = createEditor();

		editor.setText("hello world");
		editor.handleInput("\x01"); // Ctrl+A - go to start
		assert.deepEqual(editor.getCursor(), { line: 0, col: 0 });

		editor.handleInput("\x1d"); // Ctrl+] (legacy sequence for ctrl+])
		editor.handleInput("o"); // Jump to first 'o'

		assert.deepEqual(editor.getCursor(), { line: 0, col: 4 }); // 'o' in "hello"
	});

	await it("jumps forward to next occurrence after cursor", () => {
		const editor = createEditor();

		editor.setText("hello world");
		editor.handleInput("\x01"); // Ctrl+A - go to start
		// Move cursor to the 'o' in "hello" (col 4)
		for (let i = 0; i < 4; i++) editor.handleInput("\x1b[C");
		assert.deepEqual(editor.getCursor(), { line: 0, col: 4 });

		editor.handleInput("\x1d"); // Ctrl+]
		editor.handleInput("o"); // Jump to next 'o' (in "world")

		assert.deepEqual(editor.getCursor(), { line: 0, col: 7 }); // 'o' in "world"
	});

	await it("jumps forward across multiple lines", () => {
		const editor = createEditor();

		editor.setText("abc\ndef\nghi");
		// Cursor is at end (line 2, col 3). Move to line 0 via up arrows, then Ctrl+A
		editor.handleInput("\x1b[A"); // Up
		editor.handleInput("\x1b[A"); // Up - now on line 0
		editor.handleInput("\x01"); // Ctrl+A - go to start of line
		assert.deepEqual(editor.getCursor(), { line: 0, col: 0 });

		editor.handleInput("\x1d"); // Ctrl+]
		editor.handleInput("g"); // Jump to 'g' on line 3

		assert.deepEqual(editor.getCursor(), { line: 2, col: 0 });
	});

	await it("jumps backward to first occurrence before cursor on same line", () => {
		const editor = createEditor();

		editor.setText("hello world");
		// Cursor at end (col 11)
		assert.deepEqual(editor.getCursor(), { line: 0, col: 11 });

		editor.handleInput("\x1b\x1d"); // Ctrl+Alt+] (ESC followed by Ctrl+])
		editor.handleInput("o"); // Jump to last 'o' before cursor

		assert.deepEqual(editor.getCursor(), { line: 0, col: 7 }); // 'o' in "world"
	});

	await it("jumps backward across multiple lines", () => {
		const editor = createEditor();

		editor.setText("abc\ndef\nghi");
		// Cursor at end of line 3
		assert.deepEqual(editor.getCursor(), { line: 2, col: 3 });

		editor.handleInput("\x1b\x1d"); // Ctrl+Alt+]
		editor.handleInput("a"); // Jump to 'a' on line 1

		assert.deepEqual(editor.getCursor(), { line: 0, col: 0 });
	});

	await it("does nothing when character is not found (forward)", () => {
		const editor = createEditor();

		editor.setText("hello world");
		editor.handleInput("\x01"); // Ctrl+A - go to start
		assert.deepEqual(editor.getCursor(), { line: 0, col: 0 });

		editor.handleInput("\x1d"); // Ctrl+]
		editor.handleInput("z"); // 'z' doesn't exist

		assert.deepEqual(editor.getCursor(), { line: 0, col: 0 }); // Cursor unchanged
	});

	await it("does nothing when character is not found (backward)", () => {
		const editor = createEditor();

		editor.setText("hello world");
		// Cursor at end
		assert.deepEqual(editor.getCursor(), { line: 0, col: 11 });

		editor.handleInput("\x1b\x1d"); // Ctrl+Alt+]
		editor.handleInput("z"); // 'z' doesn't exist

		assert.deepEqual(editor.getCursor(), { line: 0, col: 11 }); // Cursor unchanged
	});

	await it("is case-sensitive", () => {
		const editor = createEditor();

		editor.setText("Hello World");
		editor.handleInput("\x01"); // Ctrl+A - go to start
		assert.deepEqual(editor.getCursor(), { line: 0, col: 0 });

		// Search for lowercase 'h' - should not find it (only 'H' exists)
		editor.handleInput("\x1d"); // Ctrl+]
		editor.handleInput("h");

		assert.deepEqual(editor.getCursor(), { line: 0, col: 0 }); // Cursor unchanged

		// Search for uppercase 'W' - should find it
		editor.handleInput("\x1d"); // Ctrl+]
		editor.handleInput("W");

		assert.deepEqual(editor.getCursor(), { line: 0, col: 6 }); // 'W' in "World"
	});

	await it("cancels jump mode when Ctrl+] is pressed again", () => {
		const editor = createEditor();

		editor.setText("hello world");
		editor.handleInput("\x01"); // Ctrl+A - go to start
		assert.deepEqual(editor.getCursor(), { line: 0, col: 0 });

		editor.handleInput("\x1d"); // Ctrl+] - enter jump mode
		editor.handleInput("\x1d"); // Ctrl+] again - cancel

		// Type 'o' normally - should insert, not jump
		editor.handleInput("o");
		assert.equal(editor.getText(), "ohello world");
	});

	await it("cancels jump mode on Escape and processes the Escape", () => {
		const editor = createEditor();

		editor.setText("hello world");
		editor.handleInput("\x01"); // Ctrl+A - go to start
		assert.deepEqual(editor.getCursor(), { line: 0, col: 0 });

		editor.handleInput("\x1d"); // Ctrl+] - enter jump mode
		editor.handleInput("\x1b"); // Escape - cancel jump mode

		// Cursor should be unchanged (Escape itself doesn't move cursor in editor)
		assert.deepEqual(editor.getCursor(), { line: 0, col: 0 });

		// Type 'o' normally - should insert, not jump
		editor.handleInput("o");
		assert.equal(editor.getText(), "ohello world");
	});

	await it("cancels backward jump mode when Ctrl+Alt+] is pressed again", () => {
		const editor = createEditor();

		editor.setText("hello world");
		// Cursor at end
		assert.deepEqual(editor.getCursor(), { line: 0, col: 11 });

		editor.handleInput("\x1b\x1d"); // Ctrl+Alt+] - enter backward jump mode
		editor.handleInput("\x1b\x1d"); // Ctrl+Alt+] again - cancel

		// Type 'o' normally - should insert, not jump
		editor.handleInput("o");
		assert.equal(editor.getText(), "hello worldo");
	});

	await it("searches for special characters", () => {
		const editor = createEditor();

		editor.setText("foo(bar) = baz;");
		editor.handleInput("\x01"); // Ctrl+A - go to start
		assert.deepEqual(editor.getCursor(), { line: 0, col: 0 });

		// Jump to '('
		editor.handleInput("\x1d"); // Ctrl+]
		editor.handleInput("(");

		assert.deepEqual(editor.getCursor(), { line: 0, col: 3 });

		// Jump to '='
		editor.handleInput("\x1d"); // Ctrl+]
		editor.handleInput("=");

		assert.deepEqual(editor.getCursor(), { line: 0, col: 9 });
	});

	await it("handles empty text gracefully", () => {
		const editor = createEditor();

		editor.setText("");
		assert.deepEqual(editor.getCursor(), { line: 0, col: 0 });

		editor.handleInput("\x1d"); // Ctrl+]
		editor.handleInput("x");

		assert.deepEqual(editor.getCursor(), { line: 0, col: 0 }); // Cursor unchanged
	});

	await it("starts a new undo unit after jumping to a character", () => {
		const editor = createEditor();

		editor.setText("hello world");
		editor.handleInput("\x01"); // Ctrl+A - go to start

		// Type to set lastAction to "type-word"
		editor.handleInput("x");
		assert.equal(editor.getText(), "xhello world");

		// Jump forward
		editor.handleInput("\x1d"); // Ctrl+]
		editor.handleInput("o");

		// Type more - should start a new undo unit (lastAction was reset)
		editor.handleInput("Y");
		assert.equal(editor.getText(), "xhellYo world");

		// Undo should only undo "Y", not "x" as well
		editor.handleInput("\x1b[45;5u"); // Ctrl+- (undo)
		assert.equal(editor.getText(), "xhello world");
	});
});

await describe("Editor control input", async () => {
	await it("rejects DEL and C1 control characters across every code unit in handleInput and jumpMode", () => {
		const previousKeybindings = getKeybindings();
		try {
			// Rebind backspace so raw \x7f reaches the regular-character path.
			setKeybindings(new KeybindingsManager(TUI_KEYBINDINGS, { "tui.editor.deleteCharBackward": "ctrl+h" }));
			const editor = createEditor();
			editor.handleInput("\x7f");
			editor.handleInput("\x80");
			editor.handleInput("\x9bA");
			editor.handleInput("a\x7fb");
			editor.handleInput("a\x9bb");
			editor.handleInput("a\x1bb");
			assert.equal(editor.getText(), "");

			editor.handleInput("ok");
			assert.equal(editor.getText(), "ok");
		} finally {
			setKeybindings(previousKeybindings);
		}

		// In jumpMode, DEL cancels jumpMode and falls through to backspace; C1/embedded controls cancel without jumping.
		const editor = createEditor();
		editor.setText("abc\x9bdef");
		editor.handleInput("\x01"); // col 0
		editor.handleInput("\x1d"); // Ctrl+] (jumpForward)
		editor.handleInput("\x9b"); // C1 control cancels jumpMode instead of jumping to \x9b
		assert.deepEqual(editor.getCursor(), { line: 0, col: 0 });

		editor.setText("abc");
		editor.handleInput("\x1d"); // Ctrl+] (jumpForward)
		editor.handleInput("\x7f"); // DEL cancels jumpMode and deletes 'c'
		assert.equal(editor.getText(), "ab");
	});
});

await describe("Character jump across a line start", async () => {
	await it("jumps backward across lines from cursorCol 0 even when line starts with target char", () => {
		const editor = createEditor();
		editor.setText("alpha\nalpha");
		editor.handleInput("\x01"); // Ctrl+A -> { line: 1, col: 0 }
		assert.deepEqual(editor.getCursor(), { line: 1, col: 0 });

		editor.handleInput("\x1b\x1d"); // Ctrl+Alt+] (jumpBackward)
		editor.handleInput("a");
		assert.deepEqual(editor.getCursor(), { line: 0, col: 4 });

		// Move to { line: 0, col: 0 } and jump backward again: stays put with no earlier line.
		editor.handleInput("\x01");
		assert.deepEqual(editor.getCursor(), { line: 0, col: 0 });
		editor.handleInput("\x1b\x1d");
		editor.handleInput("a");
		assert.deepEqual(editor.getCursor(), { line: 0, col: 0 });
	});
});
