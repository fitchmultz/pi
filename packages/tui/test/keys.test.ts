/**
 * Tests for keyboard input handling
 */

import assert from "node:assert";
import { afterEach, describe, it } from "node:test";
import {
	decodeKittyPrintable,
	decodePrintableKey,
	isKeyRelease,
	isKeyRepeat,
	Key,
	type KeyId,
	matchesKey,
	parseKey,
	setKittyProtocolActive,
} from "../src/keys.ts";

function withEnvVars(vars: Record<string, string | undefined>, fn: () => void): void {
	const previous = new Map<string, string | undefined>();
	for (const [name, value] of Object.entries(vars)) {
		previous.set(name, process.env[name]);
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	try {
		fn();
	} finally {
		for (const [name, value] of previous) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	}
}

describe("matchesKey and parseKey", () => {
	afterEach(() => {
		setKittyProtocolActive(false);
	});

	it("matches literal and modified plus bindings", () => {
		assert.strictEqual(matchesKey("+", "+"), true);
		assert.strictEqual(matchesKey("\x1b[43;5u", Key.ctrl("+")), true);
		assert.strictEqual(matchesKey("\x1b[27;6;43~", Key.ctrlShift("+")), true);
		assert.strictEqual(matchesKey("\x1b[43;5u", "+"), false);
	});

	describe("Kitty protocol", () => {
		it("matches and parses CSI-u alternate keys, super, digits, shifted symbols, and Dvorak precedence", () => {
			setKittyProtocolActive(true);
			const cases: Array<[string, KeyId, KeyId?]> = [
				// Non-Latin Cyrillic with PC-101 base layout key (flag 4)
				["\x1b[1089::99;5u", "ctrl+c"],
				["\x1b[1074::100;5u", "ctrl+d"],
				["\x1b[1103::122;5u", "ctrl+z"],
				["\x1b[1079::112;6u", "ctrl+shift+p", "shift+ctrl+p"],
				// Direct codepoint without base layout key
				["\x1b[99;5u", "ctrl+c"],
				// Shifted key, event type, and full CSI-u format
				["\x1b[99:67:99;2u", "shift+c"],
				["\x1b[1089::99;5:3u", "ctrl+c"],
				["\x1b[1089:1057:99;6:2u", "ctrl+shift+c", "shift+ctrl+c"],
				["\x1b[69;2u", "shift+e"],
				// Super-modified bindings
				["\x1b[107;9u", "super+k"],
				["\x1b[13;9u", "super+enter"],
				["\x1b[107;13u", Key.ctrlSuper("k"), "ctrl+super+k"],
				["\x1b[107;14u", "ctrl+shift+super+k", "shift+ctrl+super+k"],
				// Digit bindings
				["\x1b[49u", "1"],
				["\x1b[49;5u", "ctrl+1"],
				// Shifted symbols by produced character
				["\x1b[61:43;2u", "+"],
				["\x1b[61:43;6u", "ctrl++"],
				// Dvorak prefers Latin/symbol codepoint over differing base layout key
				["\x1b[107::118;5u", "ctrl+k"],
				["\x1b[47::91;5u", "ctrl+/"],
			];

			for (const [sequence, expectedMatch, expectedParse = expectedMatch] of cases) {
				assert.strictEqual(matchesKey(sequence, expectedMatch), true, `${sequence} -> ${expectedMatch}`);
				assert.strictEqual(parseKey(sequence), expectedParse, `parseKey(${sequence})`);
			}

			// Shifted '=' also matches shift+=
			assert.strictEqual(matchesKey("\x1b[61:43;2u", "shift+="), true);

			// Negative checks: wrong key, wrong modifiers, Dvorak base-key rejection, unsupported modifier bit
			const mismatches: Array<[string, KeyId]> = [
				["\x1b[107;13u", "super+k"],
				["\x1b[49;5u", "ctrl+2"],
				["\x1b[107::118;5u", "ctrl+v"],
				["\x1b[47::91;5u", "ctrl+["],
				["\x1b[1089::99;5u", "ctrl+d"],
				["\x1b[1089::99;5u", "ctrl+shift+c"],
			];
			for (const [sequence, wrongKey] of mismatches) {
				assert.strictEqual(matchesKey(sequence, wrongKey), false, `${sequence} should not match ${wrongKey}`);
			}
			assert.strictEqual(parseKey("\x1b[99;17u"), undefined);
		});

		it("normalizes Kitty keypad functional keys to logical digits, symbols, and navigation", () => {
			setKittyProtocolActive(true);
			const keypad: Array<[string, KeyId]> = [
				["\x1b[57399u", "0"],
				["\x1b[57400u", "1"],
				["\x1b[57409u", "."],
				["\x1b[57410u", "/"],
				["\x1b[57413u", "+"],
				["\x1b[57416u", ","],
				["\x1b[57417u", "left"],
				["\x1b[57418u", "right"],
				["\x1b[57419u", "up"],
				["\x1b[57420u", "down"],
				["\x1b[57421u", "pageUp"],
				["\x1b[57422u", "pageDown"],
				["\x1b[57423u", "home"],
				["\x1b[57424u", "end"],
				["\x1b[57425u", "insert"],
				["\x1b[57426u", "delete"],
			];
			for (const [sequence, expected] of keypad) {
				assert.strictEqual(matchesKey(sequence, expected), true, sequence);
				assert.strictEqual(parseKey(sequence), expected, sequence);
			}
		});

		it("treats linefeed as shift+enter when kitty is active and enter when inactive", () => {
			setKittyProtocolActive(false);
			assert.strictEqual(matchesKey("\n", "enter"), true);
			assert.strictEqual(parseKey("\n"), "enter");

			setKittyProtocolActive(true);
			assert.strictEqual(matchesKey("\n", "shift+enter"), true);
			assert.strictEqual(matchesKey("\n", "enter"), false);
			assert.strictEqual(parseKey("\n"), "shift+enter");
		});
	});

	describe("modifyOtherKeys matching", () => {
		it("matches and parses xterm modifyOtherKeys sequences and Ctrl+Alt CSI-u when kitty is inactive", () => {
			setKittyProtocolActive(false);
			const cases: Array<[string, KeyId, KeyId?]> = [
				["\x1b[27;5;99~", "ctrl+c"],
				["\x1b[27;5;100~", "ctrl+d"],
				["\x1b[27;5;122~", "ctrl+z"],
				["\x1b[27;5;13~", "ctrl+enter"],
				["\x1b[27;2;13~", "shift+enter"],
				["\x1b[27;3;13~", "alt+enter"],
				["\x1b[27;2;9~", "shift+tab"],
				["\x1b[27;5;9~", "ctrl+tab"],
				["\x1b[27;3;9~", "alt+tab"],
				["\x1b[27;1;127~", "backspace"],
				["\x1b[27;5;127~", "ctrl+backspace"],
				["\x1b[27;3;127~", "alt+backspace"],
				["\x1b[27;1;27~", "escape"],
				["\x1b[27;1;32~", "space"],
				["\x1b[27;5;32~", "ctrl+space"],
				["\x1b[27;5;47~", "ctrl+/"],
				["\x1b[27;6;43~", "ctrl++"],
				["\x1b[27;5;49~", "ctrl+1"],
				["\x1b[27;2;49~", "shift+1"],
				["\x1b[27;2;69~", "shift+e"],
				["\x1b[27;6;69~", "ctrl+shift+e", "shift+ctrl+e"],
				["\x1b[104;7u", "ctrl+alt+h"],
				["\x1b[27;7;104~", "ctrl+alt+h"],
			];

			for (const [sequence, expectedMatch, expectedParse = expectedMatch] of cases) {
				assert.strictEqual(matchesKey(sequence, expectedMatch), true, `${sequence} -> ${expectedMatch}`);
				assert.strictEqual(parseKey(sequence), expectedParse, `parseKey(${sequence})`);
			}
		});
	});

	describe("Legacy key matching and parsing", () => {
		it("matches and parses control, navigation, special, function, and rxvt sequences", () => {
			setKittyProtocolActive(false);
			const cases: Array<[string, KeyId]> = [
				["\x03", "ctrl+c"],
				["\x04", "ctrl+d"],
				["\x1b", "escape"],
				["\t", "tab"],
				["\r", "enter"],
				["\x00", "ctrl+space"],
				[" ", "space"],
				["1", "1"],
				["+", "+"],
				["\x1c", "ctrl+\\"],
				["\x1d", "ctrl+]"],
				["\x1f", "ctrl+-"],
				["\x1b\x1b", "ctrl+alt+["],
				["\x1b\x1c", "ctrl+alt+\\"],
				["\x1b\x1d", "ctrl+alt+]"],
				["\x1b\x1f", "ctrl+alt+-"],
				["\x1b[A", "up"],
				["\x1b[B", "down"],
				["\x1b[C", "right"],
				["\x1b[D", "left"],
				["\x1bOA", "up"],
				["\x1bOB", "down"],
				["\x1bOC", "right"],
				["\x1bOD", "left"],
				["\x1bOH", "home"],
				["\x1bOF", "end"],
				["\x1b[1;5H", "ctrl+home"],
				["\x1b[1;5F", "ctrl+end"],
				["\x1b[5;5~", "ctrl+pageUp"],
				["\x1b[6;5~", "ctrl+pageDown"],
				["\x1bOP", "f1"],
				["\x1b[24~", "f12"],
				["\x1b[E", "clear"],
				["\x1bp", "alt+up"],
				["\x1b[a", "shift+up"],
				["\x1bOa", "ctrl+up"],
				["\x1b[2$", "shift+insert"],
				["\x1b[2^", "ctrl+insert"],
				["\x1b[7$", "shift+home"],
				["\x1b[[5~", "pageUp"],
			];

			for (const [sequence, expected] of cases) {
				assert.strictEqual(matchesKey(sequence, expected), true, `${JSON.stringify(sequence)} -> ${expected}`);
				assert.strictEqual(parseKey(sequence), expected, `parseKey(${JSON.stringify(sequence)})`);
			}

			// Ctrl+_ aliases on 0x1f and ESC+0x1f; alt+up does not match bare up
			assert.strictEqual(matchesKey("\x1f", "ctrl+_"), true);
			assert.strictEqual(matchesKey("\x1b\x1f", "ctrl+alt+_"), true);
			assert.strictEqual(matchesKey("\x1bp", "up"), false);
		});

		it("handles raw 0x08 backspace based on local Windows Terminal vs SSH vs other terminals", () => {
			setKittyProtocolActive(false);

			withEnvVars({ WT_SESSION: undefined }, () => {
				assert.strictEqual(matchesKey("\x7f", "backspace"), true);
				assert.strictEqual(matchesKey("\x7f", "ctrl+backspace"), false);
				assert.strictEqual(parseKey("\x7f"), "backspace");
				assert.strictEqual(matchesKey("\x08", "backspace"), true);
				assert.strictEqual(matchesKey("\x08", "ctrl+backspace"), false);
				assert.strictEqual(parseKey("\x08"), "backspace");
				assert.strictEqual(matchesKey("\x08", "ctrl+h"), true);
			});

			withEnvVars(
				{ WT_SESSION: "test-session", SSH_CONNECTION: undefined, SSH_CLIENT: undefined, SSH_TTY: undefined },
				() => {
					assert.strictEqual(matchesKey("\x08", "ctrl+backspace"), true);
					assert.strictEqual(matchesKey("\x08", "backspace"), false);
					assert.strictEqual(parseKey("\x08"), "ctrl+backspace");
					assert.strictEqual(matchesKey("\x08", "ctrl+h"), true);
				},
			);

			withEnvVars(
				{ WT_SESSION: "test-session", SSH_CONNECTION: "1 2 3 4", SSH_CLIENT: "1 2 3", SSH_TTY: "/dev/pts/1" },
				() => {
					assert.strictEqual(matchesKey("\x08", "ctrl+backspace"), false);
					assert.strictEqual(matchesKey("\x08", "backspace"), true);
					assert.strictEqual(parseKey("\x08"), "backspace");
					assert.strictEqual(matchesKey("\x08", "ctrl+h"), true);
				},
			);
		});

		it("parses legacy alt-prefixed sequences when kitty is inactive and ignores them (except alt+backspace) when active", () => {
			const altCases: Array<[string, KeyId, boolean]> = [
				["\x1b ", "alt+space", false],
				["\x1b\b", "alt+backspace", true],
				["\x1b\x03", "ctrl+alt+c", false],
				["\x1bB", "alt+left", false],
				["\x1bF", "alt+right", false],
				["\x1ba", "alt+a", false],
				["\x1b1", "alt+1", false],
				["\x1b,", "alt+,", false],
				["\x1b.", "alt+.", false],
				["\x1by", "alt+y", false],
				["\x1bz", "alt+z", false],
			];

			setKittyProtocolActive(false);
			for (const [sequence, expected] of altCases) {
				assert.strictEqual(matchesKey(sequence, expected), true, `inactive ${expected}`);
				assert.strictEqual(parseKey(sequence), expected, `inactive parse ${expected}`);
			}

			setKittyProtocolActive(true);
			for (const [sequence, expected, activeMatches] of altCases) {
				assert.strictEqual(matchesKey(sequence, expected), activeMatches, `active ${expected}`);
				assert.strictEqual(parseKey(sequence), activeMatches ? expected : undefined, `active parse ${expected}`);
			}
		});

		it("matches Kitty function keys F1-F12 with and without modifiers", () => {
			const fKeys: Array<[string, KeyId]> = [
				["\x1b[P", "f1"],
				["\x1b[Q", "f2"],
				["\x1b[13~", "f3"],
				["\x1b[S", "f4"],
				["\x1b[1;5P", "ctrl+f1"],
				["\x1b[1;2S", "shift+f4"],
				["\x1b[15;5~", "ctrl+f5"],
				["\x1b[21;2~", "shift+f10"],
				["\x1b[24;3~", "alt+f12"],
				["\x1b[15;1:2~", "f5"],
			];
			for (const [sequence, expected] of fKeys) {
				assert.strictEqual(matchesKey(sequence, expected), true, sequence);
				assert.strictEqual(parseKey(sequence), expected, sequence);
			}
			assert.strictEqual(matchesKey("\x1b[1;5P", "f1"), false);
			assert.strictEqual(parseKey("\x1b[1;5R"), undefined);
			assert.strictEqual(isKeyRelease("\x1b[1;1:3P"), true);
			assert.strictEqual(isKeyRepeat("\x1b[1;1:2S"), true);
		});
	});
});

describe("Kitty key event classification", () => {
	it("agrees with key parsing on the shape of arrow and function key reports", () => {
		for (const [event, classify] of [
			[3, isKeyRelease],
			[2, isKeyRepeat],
		] as const) {
			for (const data of [`\x1b[1:${event}A`, `\x1b[99;1:${event}P`]) {
				assert.equal(parseKey(data), undefined, data);
				assert.equal(classify(data), false, data);
			}
			const f1 = `\x1b[1;1:${event}P`;
			assert.equal(parseKey(f1), "f1");
			assert.equal(classify(f1), true);

			// Event filtering still works for well-formed functional reports without a key binding.
			const unbound = `\x1b[99;1:${event}~`;
			assert.equal(parseKey(unbound), undefined);
			assert.equal(classify(unbound), true);
		}
	});

	it("uses the same CSI-u event field for key parsing and filtering with associated text", () => {
		const repeat = "\x1b[97;2:2;65:66u";
		assert.equal(parseKey(repeat), "shift+a");
		assert.equal(matchesKey(repeat, "shift+a"), true);
		assert.equal(isKeyRepeat(repeat), true);
		assert.equal(isKeyRelease(repeat), false);
		assert.equal(decodeKittyPrintable(repeat), undefined, "associated text is not a single printable key");
	});

	it("recognizes an event type only in its CSI field", () => {
		for (const [type, matches, other] of [
			[3, isKeyRelease, isKeyRepeat],
			[2, isKeyRepeat, isKeyRelease],
		] as const) {
			for (const key of [`\x1b[97::65;1:${type}u`, `\x1b[1;1:${type}A`, `\x1b[13;1:${type}~`]) {
				assert.equal(matches(key), true, key);
				assert.equal(other(key), false, key);
				assert.equal(matches(`x${key}`), false, key);
				assert.equal(matches(`${key}x`), false, key);
			}
			assert.equal(matches(`\x1b[97:65:${type}u`), false);
			assert.equal(matches(`some text:${type}F`), false);
		}
	});

	it("does not mistake the low bits of an astral key for an ASCII symbol", () => {
		const astralPlus = 0x10000 + "+".charCodeAt(0);
		const astralSlash = 0x10000 + "/".charCodeAt(0);
		assert.equal(matchesKey(`\x1b[61:${astralPlus};2u`, "+"), false);
		assert.equal(matchesKey(`\x1b[${astralSlash}::120;5u`, "ctrl+x"), true);
		assert.equal(parseKey(`\x1b[${astralSlash}::120;5u`), "ctrl+x");
		assert.equal(parseKey(`\x1b[${astralSlash}u`), undefined);
		assert.equal(parseKey("\x1b[1114112u"), undefined);
		assert.equal(parseKey("\x1b[27;2;1114112~"), undefined);
	});
});

describe("decodeKittyPrintable and decodePrintableKey", () => {
	it("decodes Kitty keypad functional keys and ignores unmapped functional keys (F13-F35)", () => {
		const cases: Array<[string, string | undefined]> = [
			["\x1b[57376u", undefined],
			["\x1b[57398;2u", undefined],
			["\x1b[57399u", "0"],
			["\x1b[57400u", "1"],
			["\x1b[57409u", "."],
			["\x1b[57410u", "/"],
			["\x1b[57411u", "*"],
			["\x1b[57412u", "-"],
			["\x1b[57413u", "+"],
			["\x1b[57415u", "="],
			["\x1b[57416u", ","],
			["\x1b[57417u", undefined],
		];
		for (const [sequence, expected] of cases) {
			assert.strictEqual(decodeKittyPrintable(sequence), expected, sequence);
		}
		assert.strictEqual(decodePrintableKey("\x1b[57382u"), undefined);
	});

	// #12727
	it("decodes printable modifyOtherKeys sequences and rejects DEL and C1 control codepoints", () => {
		const cases: Array<[string, string | undefined]> = [
			["\x1b[27;2;69~", "E"],
			["\x1b[27;2;196~", "Ä"],
			["\x1b[27;2;32~", " "],
			["\x1b[27;2;13~", undefined],
			["\x1b[27;6;69~", undefined],
			["\x1b[27;2;127~", undefined],
			["\x1b[127;2u", undefined],
			["\x1b[27;2;128~", undefined],
			["\x1b[159u", undefined],
			["\x1b[126u", "~"],
			["\x1b[160u", "\u00a0"],
		];
		for (const [sequence, expected] of cases) {
			assert.strictEqual(decodePrintableKey(sequence), expected, sequence);
		}
		assert.strictEqual(decodeKittyPrintable("\x1b[127;2u"), undefined);
		assert.strictEqual(decodeKittyPrintable("\x1b[127u"), undefined);
	});
});
