// The tmux sheet's input check (`own.ts`): any language or punctuation and any length, but no control characters. tmux
// itself decides which names it accepts when the detached session is created.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isTmuxNewName } from "../own.ts";

await describe("tmux session names", async () => {
	await it("accepts long names and any language or punctuation", () => {
		const long = "x".repeat(300);
		assert.equal(isTmuxNewName(long), true);
		assert.equal(isTmuxNewName("café + テスト 'x' $HOME"), true);
		assert.equal(isTmuxNewName(""), false);
	});

	await it("refuses control characters", () => {
		assert.equal(isTmuxNewName("line\nbreak"), false);
		assert.equal(isTmuxNewName("tab\there"), false);
	});
});
