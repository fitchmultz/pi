import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createEditor, pasteText, sendKeys, typeText } from "./editor-fixtures.ts";

await describe("Kill ring", async () => {
	await it("Ctrl+W saves deleted text to kill ring and Ctrl+Y yanks it", () => {
		const editor = createEditor();

		editor.setText("foo bar baz");
		editor.handleInput("\x17"); // Ctrl+W - deletes "baz"
		assert.equal(editor.getText(), "foo bar ");

		// Move to beginning and yank
		editor.handleInput("\x01"); // Ctrl+A
		editor.handleInput("\x19"); // Ctrl+Y
		assert.equal(editor.getText(), "bazfoo bar ");
	});

	await it("Ctrl+U saves deleted text to kill ring", () => {
		const editor = createEditor();

		editor.setText("hello world");
		// Move cursor to middle
		editor.handleInput("\x01"); // Ctrl+A (start)
		editor.handleInput("\x1b[C"); // Right 5 times
		editor.handleInput("\x1b[C");
		editor.handleInput("\x1b[C");
		editor.handleInput("\x1b[C");
		editor.handleInput("\x1b[C");
		editor.handleInput("\x1b[C"); // After "hello "

		editor.handleInput("\x15"); // Ctrl+U - deletes "hello "
		assert.equal(editor.getText(), "world");

		editor.handleInput("\x19"); // Ctrl+Y
		assert.equal(editor.getText(), "hello world");
	});

	await it("Ctrl+K saves deleted text to kill ring", () => {
		const editor = createEditor();

		editor.setText("hello world");
		editor.handleInput("\x01"); // Ctrl+A (start)
		editor.handleInput("\x0b"); // Ctrl+K - deletes "hello world"

		assert.equal(editor.getText(), "");

		editor.handleInput("\x19"); // Ctrl+Y
		assert.equal(editor.getText(), "hello world");
	});

	await it("Ctrl+Y does nothing when kill ring is empty", () => {
		const editor = createEditor();

		editor.setText("test");
		editor.handleInput("\x19"); // Ctrl+Y
		assert.equal(editor.getText(), "test");
	});

	await it("Alt+Y cycles through kill ring after Ctrl+Y", () => {
		const editor = createEditor();

		// Create kill ring with multiple entries
		editor.setText("first");
		editor.handleInput("\x17"); // Ctrl+W - deletes "first"
		editor.setText("second");
		editor.handleInput("\x17"); // Ctrl+W - deletes "second"
		editor.setText("third");
		editor.handleInput("\x17"); // Ctrl+W - deletes "third"

		// Kill ring now has: [first, second, third]
		assert.equal(editor.getText(), "");

		editor.handleInput("\x19"); // Ctrl+Y - yanks "third" (most recent)
		assert.equal(editor.getText(), "third");

		editor.handleInput("\x1by"); // Alt+Y - cycles to "second"
		assert.equal(editor.getText(), "second");

		editor.handleInput("\x1by"); // Alt+Y - cycles to "first"
		assert.equal(editor.getText(), "first");

		editor.handleInput("\x1by"); // Alt+Y - cycles back to "third"
		assert.equal(editor.getText(), "third");
	});

	await it("Alt+Y does nothing if kill ring has ≤1 entry", () => {
		const editor = createEditor();

		editor.setText("only");
		editor.handleInput("\x17"); // Ctrl+W - deletes "only"

		editor.handleInput("\x19"); // Ctrl+Y - yanks "only"
		assert.equal(editor.getText(), "only");

		editor.handleInput("\x1by"); // Alt+Y - should do nothing (only 1 entry)
		assert.equal(editor.getText(), "only");
	});

	await it("consecutive Ctrl+W accumulates into one kill ring entry", () => {
		const editor = createEditor();

		editor.setText("one two three");
		editor.handleInput("\x17"); // Ctrl+W - deletes "three"
		editor.handleInput("\x17"); // Ctrl+W - deletes "two " (prepended)
		editor.handleInput("\x17"); // Ctrl+W - deletes "one " (prepended)

		assert.equal(editor.getText(), "");

		// Should be one combined entry
		editor.handleInput("\x19"); // Ctrl+Y
		assert.equal(editor.getText(), "one two three");
	});

	await it("Ctrl+U accumulates multiline deletes including newlines", () => {
		const editor = createEditor();

		// Start with multiline text, cursor at end
		editor.setText("line1\nline2\nline3");
		// Cursor is at end of line3 (line 2, col 5)

		// Delete "line3"
		editor.handleInput("\x15"); // Ctrl+U
		assert.equal(editor.getText(), "line1\nline2\n");

		// Delete newline (at start of empty line 2, merges with line1)
		editor.handleInput("\x15"); // Ctrl+U
		assert.equal(editor.getText(), "line1\nline2");

		// Delete "line2"
		editor.handleInput("\x15"); // Ctrl+U
		assert.equal(editor.getText(), "line1\n");

		// Delete newline
		editor.handleInput("\x15"); // Ctrl+U
		assert.equal(editor.getText(), "line1");

		// Delete "line1"
		editor.handleInput("\x15"); // Ctrl+U
		assert.equal(editor.getText(), "");

		// All deletions accumulated into one entry: "line1\nline2\nline3"
		editor.handleInput("\x19"); // Ctrl+Y
		assert.equal(editor.getText(), "line1\nline2\nline3");
	});

	await it("backward deletions prepend, forward deletions append during accumulation", () => {
		const editor = createEditor();

		editor.setText("prefix|suffix");
		// Position cursor at |
		editor.handleInput("\x01"); // Ctrl+A
		for (let i = 0; i < 6; i++) {
			editor.handleInput("\x1b[C");
		} // Move right 6 times

		editor.handleInput("\x0b"); // Ctrl+K - deletes "suffix" (forward)
		editor.handleInput("\x0b"); // Ctrl+K - deletes "|" (forward, appended)
		assert.equal(editor.getText(), "prefix");

		editor.handleInput("\x19"); // Ctrl+Y
		assert.equal(editor.getText(), "prefix|suffix");
	});

	await it("non-delete actions break kill accumulation", () => {
		const editor = createEditor();

		// Delete "baz", then type "x" to break accumulation, then delete "x"
		editor.setText("foo bar baz");
		editor.handleInput("\x17"); // Ctrl+W - deletes "baz"
		assert.equal(editor.getText(), "foo bar ");

		editor.handleInput("x"); // Typing breaks accumulation
		assert.equal(editor.getText(), "foo bar x");

		editor.handleInput("\x17"); // Ctrl+W - deletes "x" (separate entry, not accumulated)
		assert.equal(editor.getText(), "foo bar ");

		// Yank most recent - should be "x", not "xbaz"
		editor.handleInput("\x19"); // Ctrl+Y
		assert.equal(editor.getText(), "foo bar x");

		// Cycle to previous - should be "baz" (separate entry)
		editor.handleInput("\x1by"); // Alt+Y
		assert.equal(editor.getText(), "foo bar baz");
	});

	await it("non-yank actions break Alt+Y chain", () => {
		const editor = createEditor();

		editor.setText("first");
		editor.handleInput("\x17"); // Ctrl+W
		editor.setText("second");
		editor.handleInput("\x17"); // Ctrl+W
		editor.setText("");

		editor.handleInput("\x19"); // Ctrl+Y - yanks "second"
		assert.equal(editor.getText(), "second");

		editor.handleInput("x"); // Type breaks yank chain
		assert.equal(editor.getText(), "secondx");

		editor.handleInput("\x1by"); // Alt+Y - should do nothing
		assert.equal(editor.getText(), "secondx");
	});

	await it("kill ring rotation persists after cycling", () => {
		const editor = createEditor();

		editor.setText("first");
		editor.handleInput("\x17"); // deletes "first"
		editor.setText("second");
		editor.handleInput("\x17"); // deletes "second"
		editor.setText("third");
		editor.handleInput("\x17"); // deletes "third"
		editor.setText("");

		// Ring: [first, second, third]

		editor.handleInput("\x19"); // Ctrl+Y - yanks "third"
		editor.handleInput("\x1by"); // Alt+Y - cycles to "second", ring rotates

		// Now ring is: [third, first, second]
		assert.equal(editor.getText(), "second");

		// Do something else
		editor.handleInput("x");
		editor.setText("");

		// New yank should get "second" (now at end after rotation)
		editor.handleInput("\x19"); // Ctrl+Y
		assert.equal(editor.getText(), "second");
	});

	await it("consecutive deletions across lines coalesce into one entry", () => {
		const editor = createEditor();

		// "1\n2\n3" with cursor at end, delete everything with Ctrl+W
		editor.setText("1\n2\n3");
		editor.handleInput("\x17"); // Ctrl+W - deletes "3"
		assert.equal(editor.getText(), "1\n2\n");

		editor.handleInput("\x17"); // Ctrl+W - deletes newline (merge with prev line)
		assert.equal(editor.getText(), "1\n2");

		editor.handleInput("\x17"); // Ctrl+W - deletes "2"
		assert.equal(editor.getText(), "1\n");

		editor.handleInput("\x17"); // Ctrl+W - deletes newline
		assert.equal(editor.getText(), "1");

		editor.handleInput("\x17"); // Ctrl+W - deletes "1"
		assert.equal(editor.getText(), "");

		// All deletions should have accumulated into one entry
		editor.handleInput("\x19"); // Ctrl+Y
		assert.equal(editor.getText(), "1\n2\n3");
	});

	await it("Ctrl+K at line end deletes newline and coalesces", () => {
		const editor = createEditor();

		// "ab" on line 1, "cd" on line 2, cursor at end of line 1
		editor.setText("");
		editor.handleInput("a");
		editor.handleInput("b");
		editor.handleInput("\n");
		editor.handleInput("c");
		editor.handleInput("d");
		// Move to end of first line
		editor.handleInput("\x1b[A"); // Up arrow
		editor.handleInput("\x05"); // Ctrl+E - end of line

		// Now at end of "ab", Ctrl+K should delete newline (merge with "cd")
		editor.handleInput("\x0b"); // Ctrl+K - deletes newline
		assert.equal(editor.getText(), "abcd");

		// Continue deleting
		editor.handleInput("\x0b"); // Ctrl+K - deletes "cd"
		assert.equal(editor.getText(), "ab");

		// Both deletions should accumulate
		editor.handleInput("\x19"); // Ctrl+Y
		assert.equal(editor.getText(), "ab\ncd");
	});

	await it("handles yank-pop in middle of text", () => {
		const editor = createEditor();

		// Create two kill ring entries
		editor.setText("FIRST");
		editor.handleInput("\x17"); // Ctrl+W - deletes "FIRST"
		editor.setText("SECOND");
		editor.handleInput("\x17"); // Ctrl+W - deletes "SECOND"

		// Ring: ["FIRST", "SECOND"]

		// Set up "hello world" and position cursor after "hello "
		editor.setText("hello world");
		editor.handleInput("\x01"); // Ctrl+A - go to start of line
		for (let i = 0; i < 6; i++) {
			editor.handleInput("\x1b[C");
		} // Move right 6

		// Yank "SECOND" in the middle
		editor.handleInput("\x19"); // Ctrl+Y
		assert.equal(editor.getText(), "hello SECONDworld");

		// Yank-pop replaces "SECOND" with "FIRST"
		editor.handleInput("\x1by"); // Alt+Y
		assert.equal(editor.getText(), "hello FIRSTworld");
	});

	await it("multiline yank and yank-pop in middle of text", () => {
		const editor = createEditor();

		// Create single-line entry
		editor.setText("SINGLE");
		editor.handleInput("\x17"); // Ctrl+W - deletes "SINGLE"

		// Create multiline entry via consecutive Ctrl+U
		editor.setText("A\nB");
		editor.handleInput("\x15"); // Ctrl+U - deletes "B"
		editor.handleInput("\x15"); // Ctrl+U - deletes newline
		editor.handleInput("\x15"); // Ctrl+U - deletes "A"
		// Ring: ["SINGLE", "A\nB"]

		// Insert in middle of "hello world"
		editor.setText("hello world");
		editor.handleInput("\x01"); // Ctrl+A
		for (let i = 0; i < 6; i++) {
			editor.handleInput("\x1b[C");
		}

		// Yank multiline "A\nB"
		editor.handleInput("\x19"); // Ctrl+Y
		assert.equal(editor.getText(), "hello A\nBworld");

		// Yank-pop replaces with "SINGLE"
		editor.handleInput("\x1by"); // Alt+Y
		assert.equal(editor.getText(), "hello SINGLEworld");
	});

	await it("Alt+D deletes word forward and saves to kill ring", () => {
		const editor = createEditor();

		editor.setText("hello world test");
		editor.handleInput("\x01"); // Ctrl+A - go to start

		editor.handleInput("\x1bd"); // Alt+D - deletes "hello"
		assert.equal(editor.getText(), " world test");

		editor.handleInput("\x1bd"); // Alt+D - deletes " world" (skips whitespace, then word)
		assert.equal(editor.getText(), " test");

		// Yank should get accumulated text
		editor.handleInput("\x19"); // Ctrl+Y
		assert.equal(editor.getText(), "hello world test");
	});

	await it("Alt+D at end of line deletes newline", () => {
		const editor = createEditor();

		editor.setText("line1\nline2");
		// Move to start of document, then to end of first line
		editor.handleInput("\x1b[A"); // Up arrow - go to first line
		editor.handleInput("\x05"); // Ctrl+E - end of line

		editor.handleInput("\x1bd"); // Alt+D - deletes newline (merges lines)
		assert.equal(editor.getText(), "line1line2");

		editor.handleInput("\x19"); // Ctrl+Y
		assert.equal(editor.getText(), "line1\nline2");
	});
});

await describe("Undo", async () => {
	await it("does nothing when undo stack is empty", () => {
		const editor = createEditor();

		editor.handleInput("\x1b[45;5u"); // Ctrl+- (undo)
		assert.equal(editor.getText(), "");
	});

	for (const [typed, states] of [
		["hello world", ["hello", ""]],
		["hello  ", ["hello ", "hello", ""]],
		["hello\nworld", ["hello\n", "hello", ""]],
	] as const) {
		await it(`undoes typing ${JSON.stringify(typed)} at word and whitespace boundaries`, () => {
			const editor = createEditor();
			typeText(editor, typed);
			for (const state of states) {
				editor.handleInput("\x1b[45;5u");
				assert.equal(editor.getText(), state);
			}
		});
	}

	await it("deletes with Shift+Backspace and Shift+Delete", () => {
		const editor = createEditor();
		editor.setText("abcdef");

		editor.handleInput("\x1b[27;2;127~"); // modifyOtherKeys Shift+Backspace
		editor.handleInput("\x1b[127;2u"); // Kitty CSI-u Shift+Backspace
		assert.equal(editor.getText(), "abcd");

		editor.handleInput("\x1b[H"); // Home
		editor.handleInput("\x1b[3;2~"); // Shift+Delete
		assert.equal(editor.getText(), "bcd");
	});

	for (const [action, keys, deleted, column] of [
		["Backspace", ["\x7f"], "hello worl", 11],
		["Delete", ["\x01", "\x1b[C", "\x1b[3~"], "hllo world", 1],
		["Ctrl+W", ["\x17"], "hello ", 11],
		["Ctrl+K", ["\x1b[1;5D", "\x0b"], "hello ", 6],
		["Ctrl+U", ["\x1b[1;5D", "\x15"], "world", 6],
	] as const) {
		await it(`undoes ${action} and restores the cursor`, () => {
			const editor = createEditor();
			editor.setText("hello world");
			sendKeys(editor, ...keys);
			assert.equal(editor.getText(), deleted);
			editor.handleInput("\x1b[45;5u");
			assert.equal(editor.getText(), "hello world");
			assert.deepEqual(editor.getCursor(), { line: 0, col: column });
		});
	}

	await it("undoes yank", () => {
		const editor = createEditor();

		typeText(editor, "hello ");
		editor.handleInput("\x17"); // Ctrl+W - delete "hello "
		editor.handleInput("\x19"); // Ctrl+Y - yank
		assert.equal(editor.getText(), "hello ");

		editor.handleInput("\x1b[45;5u"); // Ctrl+- (undo)
		assert.equal(editor.getText(), "");
	});

	for (const [method, inserted, cursor] of [
		["paste", "beep boop", { line: 0, col: 14 }],
		["paste", "line1\nline2\nline3", { line: 2, col: 5 }],
		["insert", "/tmp/image.png", { line: 0, col: 19 }],
		["insert", "line1\nline2\nline3", { line: 2, col: 5 }],
	] as const) {
		await it(`undoes ${method} of ${JSON.stringify(inserted)} atomically`, () => {
			const editor = createEditor();
			editor.setText("hello world");
			sendKeys(editor, "\x1b[1;5D", "\x1b[D");
			if (method === "paste") {
				pasteText(editor, inserted);
			} else {
				editor.insertTextAtCursor(inserted);
			}
			assert.equal(editor.getText(), `hello${inserted} world`);
			assert.deepEqual(editor.getCursor(), cursor);
			editor.handleInput("\x1b[45;5u");
			assert.equal(editor.getText(), "hello world");
			assert.deepEqual(editor.getCursor(), { line: 0, col: 5 });
		});
	}

	await it("insertTextAtCursor normalizes CRLF and CR line endings", () => {
		const editor = createEditor();

		editor.setText("");

		// Insert text with CRLF
		editor.insertTextAtCursor("a\r\nb\r\nc");
		assert.equal(editor.getText(), "a\nb\nc");

		editor.handleInput("\x1b[45;5u"); // Undo
		assert.equal(editor.getText(), "");

		// Insert text with CR only
		editor.insertTextAtCursor("x\ry\rz");
		assert.equal(editor.getText(), "x\ny\nz");
	});

	await it("undoes setText to empty string", () => {
		const editor = createEditor();

		typeText(editor, "hello world");
		assert.equal(editor.getText(), "hello world");

		editor.setText("");
		assert.equal(editor.getText(), "");

		editor.handleInput("\x1b[45;5u"); // Ctrl+- (undo)
		assert.equal(editor.getText(), "hello world");
	});

	await it("clears undo stack on submit", () => {
		const editor = createEditor();
		let submitted = "";
		editor.onSubmit = (text) => {
			submitted = text;
		};

		typeText(editor, "hello");
		editor.handleInput("\r"); // Enter - submit

		assert.equal(submitted, "hello");
		assert.equal(editor.getText(), "");

		// Undo should do nothing - stack was cleared
		editor.handleInput("\x1b[45;5u"); // Ctrl+- (undo)
		assert.equal(editor.getText(), "");
	});

	await it("undo restores to pre-history state even after multiple history navigations", () => {
		const editor = createEditor();

		// Add history entries
		editor.addToHistory("first");
		editor.addToHistory("second");
		editor.addToHistory("third");

		// Type something
		typeText(editor, "current");
		assert.equal(editor.getText(), "current");

		// Clear editor
		editor.handleInput("\x17"); // Ctrl+W
		assert.equal(editor.getText(), "");

		// Navigate through history multiple times
		editor.handleInput("\x1b[A"); // Up - "third"
		assert.equal(editor.getText(), "third");
		editor.handleInput("\x1b[A"); // Up - "second"
		assert.equal(editor.getText(), "second");
		editor.handleInput("\x1b[A"); // Up - "first"
		assert.equal(editor.getText(), "first");

		// Undo should go back to "" (state before we started browsing), not intermediate states
		editor.handleInput("\x1b[45;5u"); // Ctrl+- (undo)
		assert.equal(editor.getText(), "");

		// Another undo goes back to "current"
		editor.handleInput("\x1b[45;5u"); // Ctrl+- (undo)
		assert.equal(editor.getText(), "current");
	});

	await it("cursor movement starts new undo unit", () => {
		const editor = createEditor();

		typeText(editor, "hello world");
		assert.equal(editor.getText(), "hello world");

		// Move cursor left 5 (to after "hello ")
		for (let i = 0; i < 5; i++) {
			editor.handleInput("\x1b[D");
		}

		// Type "lol" in the middle
		typeText(editor, "lol");
		assert.equal(editor.getText(), "hello lolworld");

		// Undo should restore to "hello world" (before inserting "lol")
		editor.handleInput("\x1b[45;5u"); // Ctrl+- (undo)
		assert.equal(editor.getText(), "hello world");

		editor.handleInput("|");
		assert.equal(editor.getText(), "hello |world");
	});

	await it("no-op delete operations do not push undo snapshots", () => {
		const editor = createEditor();

		typeText(editor, "hello");
		assert.equal(editor.getText(), "hello");

		// Delete word on empty - multiple times (should be no-ops)
		editor.handleInput("\x17"); // Ctrl+W - deletes "hello"
		assert.equal(editor.getText(), "");
		editor.handleInput("\x17"); // Ctrl+W - no-op (nothing to delete)
		editor.handleInput("\x17"); // Ctrl+W - no-op

		// Single undo should restore "hello"
		editor.handleInput("\x1b[45;5u"); // Ctrl+- (undo)
		assert.equal(editor.getText(), "hello");
	});
});
