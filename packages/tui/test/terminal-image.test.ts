/**
 * Tests for terminal image detection and line handling
 */

import assert from "node:assert";
import cp, { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { syncBuiltinESMExports } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { Image, setImageTranscoder } from "../src/components/image.ts";
import {
	createImageContentKey,
	flushPendingImageEncodings,
	hasPendingImageEncodings,
	MAX_ENCODED_IMAGE_CHARS,
	MAX_ENCODED_IMAGE_ENTRIES,
	onAsyncImageReady,
	pngEncoding,
	setAsyncImageTranscoder,
	setAsyncSixelEncoder,
} from "../src/image-encoding.ts";
import { withDeferredScrollLayout } from "../src/image-visibility.ts";
import {
	type CachedKittyImage,
	deleteKittyUnicodeImage,
	deleteKittyUnicodeImages,
	encodeKittyUnicodeUpload,
	MAX_TMUX_PASSTHROUGH_BYTES,
	prepareKittyUnicodeUploads,
	registerKittyUnicodeImage,
	renderKittyUnicodePlaceholderLines,
} from "../src/kitty-unicode.ts";
import {
	allocateImageId,
	cropKittyImageLine,
	cropSixelImageLine,
	deleteAllKittyImages,
	deleteAllKittyPlacements,
	deleteKittyImage,
	detectCapabilities,
	encodeITerm2,
	encodeKitty,
	getCapabilities,
	getCellDimensions,
	getGifDimensions,
	getImageLineExtent,
	getJpegDimensions,
	getKittyImageMetadata,
	getKittyImagePlacement,
	getKittyImagePlacementRows,
	getPngDimensions,
	getSixelImageMetadata,
	getWebpDimensions,
	hyperlink,
	imageFallback,
	isImageLine,
	isSixelImageLine,
	onCapabilitiesChange,
	parseTmuxProbeOutput,
	probeTmuxCapabilitiesAsync,
	readImageDimensions,
	refreshCapabilities,
	registerKittyImageMetadata,
	renderImage,
	resetCapabilitiesCache,
	setCapabilities,
	setCapabilityOverrides,
	setCellDimensions,
	setSixelEncoder,
	stripImageSequences,
} from "../src/terminal-image.ts";
import { compositeTuiLine } from "../src/tui.ts";
import { TuiAltScreen } from "../src/tui-alt-screen.ts";
import { TuiMainScreen } from "../src/tui-main-screen.ts";
import { sliceByColumn, stripTerminalSequences, visibleWidth } from "../src/utils.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

const ENV_KEYS = [
	"TERM",
	"TERM_PROGRAM",
	"TERM_PROGRAM_VERSION",
	"LC_TERMINAL",
	"LC_TERMINAL_VERSION",
	"ORCA_IMAGE_PROTOCOL",
	"TERMINAL_EMULATOR",
	"COLORTERM",
	"TMUX",
	"TMUX_PANE",
	"POCKETMUX",
	"KITTY_WINDOW_ID",
	"GHOSTTY_RESOURCES_DIR",
	"WEZTERM_PANE",
	"ITERM_SESSION_ID",
	"WT_SESSION",
	"ALACRITTY_WINDOW_ID",
	"CMUX_WORKSPACE_ID",
	"WARP_SESSION_ID",
	"WARP_TERMINAL_SESSION_UUID",
	"PI_HYPERLINKS",
	"PI_IMAGE_PROTOCOL",
	"PI_TRUE_COLOR",
] as const;

function withEnv<T>(overrides: Record<string, string | undefined>, fn: () => T): T {
	const saved: Record<string, string | undefined> = {};
	for (const key of ENV_KEYS) {
		saved[key] = process.env[key];
		delete process.env[key];
	}
	try {
		for (const [k, v] of Object.entries(overrides)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
		return fn();
	} finally {
		for (const key of ENV_KEYS) {
			if (saved[key] === undefined) delete process.env[key];
			else process.env[key] = saved[key];
		}
	}
}

describe("isImageLine", () => {
	describe("iTerm2 image protocol", () => {
		it("should detect iTerm2 image escape sequence at start of line", () => {
			// iTerm2 image escape sequence: ESC ]1337;File=...
			const iterm2ImageLine = "\x1b]1337;File=size=100,100;inline=1:base64encodeddata==\x07";
			assert.strictEqual(isImageLine(iterm2ImageLine), true);
		});

		it("should detect iTerm2 image escape sequence with text before it", () => {
			// Simulating a line that has text then image data (bug scenario)
			const lineWithTextAndImage = "Some text \x1b]1337;File=size=100,100;inline=1:base64data==\x07 more text";
			assert.strictEqual(isImageLine(lineWithTextAndImage), true);
		});

		it("should detect iTerm2 image escape sequence in middle of long line", () => {
			// Simulate a very long line with image data in the middle
			const longLineWithImage =
				"Text before image..." + "\x1b]1337;File=inline=1:verylongbase64data==" + "...text after";
			assert.strictEqual(isImageLine(longLineWithImage), true);
		});

		it("should detect iTerm2 image escape sequence at end of line", () => {
			const lineWithImageAtEnd = "Regular text ending with \x1b]1337;File=inline=1:base64data==\x07";
			assert.strictEqual(isImageLine(lineWithImageAtEnd), true);
		});

		it("should detect minimal iTerm2 image escape sequence", () => {
			const minimalImageLine = "\x1b]1337;File=:\x07";
			assert.strictEqual(isImageLine(minimalImageLine), true);
		});
	});

	describe("Kitty image protocol", () => {
		it("should detect Kitty image escape sequence at start of line", () => {
			// Kitty image escape sequence: ESC _G
			const kittyImageLine = "\x1b_Ga=T,f=100,t=f,d=base64data...\x1b\\\x1b_Gm=i=1;\x1b\\";
			assert.strictEqual(isImageLine(kittyImageLine), true);
		});

		it("should detect Kitty image escape sequence with text before it", () => {
			// Bug scenario: text + image data in same line
			const lineWithTextAndKittyImage = "Output: \x1b_Ga=T,f=100;data...\x1b\\\x1b_Gm=i=1;\x1b\\";
			assert.strictEqual(isImageLine(lineWithTextAndKittyImage), true);
		});

		it("should detect Kitty image escape sequence with padding", () => {
			// Kitty protocol adds padding to escape sequences
			const kittyWithPadding = "  \x1b_Ga=T,f=100...\x1b\\\x1b_Gm=i=1;\x1b\\  ";
			assert.strictEqual(isImageLine(kittyWithPadding), true);
		});
	});

	describe("Bug regression tests", () => {
		it("should detect image sequences in very long lines (304k+ chars)", () => {
			// This simulates the crash scenario: a line with 304,401 chars
			// containing image escape sequences somewhere
			const base64Char = "A".repeat(100); // 100 chars of base64-like data
			const imageSequence = "\x1b]1337;File=size=800,600;inline=1:";

			// Build a long line with image sequence
			const longLine =
				"Text prefix " +
				imageSequence +
				base64Char.repeat(3000) + // ~300,000 chars
				" suffix";

			assert.strictEqual(longLine.length > 300000, true);
			assert.strictEqual(isImageLine(longLine), true);
		});

		it("should detect image sequences when terminal doesn't support images", () => {
			// The bug occurred when getImageEscapePrefix() returned null
			// isImageLine should still detect image sequences regardless
			const lineWithImage = "Read image file [image/jpeg]\x1b]1337;File=inline=1:base64data==\x07";
			assert.strictEqual(isImageLine(lineWithImage), true);
		});

		it("should detect image sequences with ANSI codes before them", () => {
			// Text might have ANSI styling before image data
			const lineWithAnsiAndImage = "\x1b[31mError output \x1b]1337;File=inline=1:image==\x07";
			assert.strictEqual(isImageLine(lineWithAnsiAndImage), true);
		});

		it("should detect image sequences with ANSI codes after them", () => {
			const lineWithImageAndAnsi = "\x1b_Ga=T,f=100:data...\x1b\\\x1b_Gm=i=1;\x1b\\\x1b[0m reset";
			assert.strictEqual(isImageLine(lineWithImageAndAnsi), true);
		});
	});

	describe("Negative cases - lines without images", () => {
		it("should not detect images in plain text lines", () => {
			const plainText = "This is just a regular text line without any escape sequences";
			assert.strictEqual(isImageLine(plainText), false);
		});

		it("should not detect images in lines with only ANSI codes", () => {
			const ansiText = "\x1b[31mRed text\x1b[0m and \x1b[32mgreen text\x1b[0m";
			assert.strictEqual(isImageLine(ansiText), false);
		});

		it("should not detect images in lines with cursor movement codes", () => {
			const cursorCodes = "\x1b[1A\x1b[2KLine cleared and moved up";
			assert.strictEqual(isImageLine(cursorCodes), false);
		});

		it("should not detect images in lines with partial iTerm2 sequences", () => {
			// Similar prefix but missing the complete sequence
			const partialSequence = "Some text with ]1337;File but missing ESC at start";
			assert.strictEqual(isImageLine(partialSequence), false);
		});

		it("should not detect images in lines with partial Kitty sequences", () => {
			// Similar prefix but missing the complete sequence
			const partialSequence = "Some text with _G but missing ESC at start";
			assert.strictEqual(isImageLine(partialSequence), false);
		});

		it("should not detect images in empty lines", () => {
			assert.strictEqual(isImageLine(""), false);
		});

		it("should not detect images in lines with newlines only", () => {
			assert.strictEqual(isImageLine("\n"), false);
			assert.strictEqual(isImageLine("\n\n"), false);
		});
	});

	describe("Mixed content scenarios", () => {
		it("should detect images when line has both Kitty and iTerm2 sequences", () => {
			const mixedLine = "Kitty: \x1b_Ga=T...\x1b\\\x1b_Gm=i=1;\x1b\\ iTerm2: \x1b]1337;File=inline=1:data==\x07";
			assert.strictEqual(isImageLine(mixedLine), true);
		});

		it("should detect image in line with multiple text and image segments", () => {
			const complexLine = "Start \x1b]1337;File=img1==\x07 middle \x1b]1337;File=img2==\x07 end";
			assert.strictEqual(isImageLine(complexLine), true);
		});

		it("should not falsely detect image in line with file path containing keywords", () => {
			// File path might contain "1337" or "File" but without escape sequences
			const filePathLine = "/path/to/File_1337_backup/image.jpg";
			assert.strictEqual(isImageLine(filePathLine), false);
		});
	});
});

describe("detectCapabilities", () => {
	it("PIF-455: fullscreen reuses startup detection and main-screen resize probes asynchronously", (t) => {
		const spawned = channel("child_process");
		let asyncCalls = 0;
		const count = () => {
			asyncCalls++;
		};
		const sync = t.mock.method(cp, "execFileSync", () => "PANE\t$1\t1\t9x18\tall\n");
		syncBuiltinESMExports();
		spawned.subscribe(count);
		t.after(() => {
			spawned.unsubscribe(count);
			sync.mock.restore();
			syncBuiltinESMExports();
			resetCapabilitiesCache();
		});
		withEnv({ TMUX: "/tmp/pi-no-server,0,0", TERM: "tmux-256color" }, () => {
			resetCapabilitiesCache();
			getCapabilities();
			const fullscreen = new TuiAltScreen(new VirtualTerminal());
			fullscreen.start();
			fullscreen.stop();
			assert.equal(sync.mock.callCount(), 1);
			assert.equal(asyncCalls, 0, "startup should reuse the detected client set");

			resetCapabilitiesCache();
			const terminal = new VirtualTerminal();
			const main = new TuiMainScreen(terminal);
			main.start();
			try {
				const initial = sync.mock.callCount();
				terminal.resize(90, 24);
				terminal.resize(100, 24);
				assert.equal(sync.mock.callCount(), initial);
				assert.equal(asyncCalls, 1);
			} finally {
				main.stop();
			}
		});
	});

	it("defaults to hyperlinks: false for unknown terminals", () => {
		withEnv({}, () => {
			const caps = detectCapabilities();
			assert.strictEqual(caps.hyperlinks, false);
			assert.strictEqual(caps.images, null);
		});
	});

	it("applies environment overrides", () => {
		assert.deepStrictEqual(
			withEnv({ PI_HYPERLINKS: "1", PI_IMAGE_PROTOCOL: "kitty", PI_TRUE_COLOR: "1" }, () => detectCapabilities()),
			{ images: "kitty", trueColor: true, hyperlinks: true },
		);
		assert.deepStrictEqual(
			withEnv({ TERM_PROGRAM: "iterm.app", PI_HYPERLINKS: "0", PI_IMAGE_PROTOCOL: "none", PI_TRUE_COLOR: "0" }, () =>
				detectCapabilities(),
			),
			{ images: null, trueColor: false, hyperlinks: false },
		);
	});

	it("preserves auto-detection for auto environment overrides", () => {
		assert.deepStrictEqual(
			withEnv(
				{
					TERM_PROGRAM: "ghostty",
					PI_HYPERLINKS: "auto",
					PI_IMAGE_PROTOCOL: "auto",
					PI_TRUE_COLOR: "auto",
				},
				() => detectCapabilities(),
			),
			{ images: "kitty", trueColor: true, hyperlinks: true },
		);
	});

	it("applies and clears programmatic overrides", () => {
		withEnv({ PI_HYPERLINKS: "1", PI_IMAGE_PROTOCOL: "kitty", PI_TRUE_COLOR: "1" }, () => {
			setCapabilityOverrides({ images: null, trueColor: false, hyperlinks: false });
			try {
				assert.deepStrictEqual(getCapabilities(), { images: null, trueColor: false, hyperlinks: false });
				setCapabilityOverrides({});
				assert.deepStrictEqual(getCapabilities(), { images: "kitty", trueColor: true, hyperlinks: true });
			} finally {
				setCapabilityOverrides({});
				resetCapabilitiesCache();
			}
		});
	});

	it("bypasses the tmux probe when hyperlinks are overridden", () => {
		let probed = false;
		const caps = withEnv(
			{ TMUX: "/tmp/tmux-1000/default,1234,0", PI_HYPERLINKS: "1", PI_IMAGE_PROTOCOL: "kitty" },
			() =>
				detectCapabilities(() => {
					probed = true;
					return false;
				}),
		);
		assert.strictEqual(probed, false);
		assert.strictEqual(caps.hyperlinks, true);
		assert.strictEqual(caps.images, "kitty");
	});

	it("reads off, on, and all from the pane's actual tmux passthrough option", (t) => {
		const version = spawnSync("tmux", ["-V"], { encoding: "utf8" }).stdout?.match(/tmux (\d+)\.(\d+)/);
		if (!version || Number(version[1]) < 3 || (Number(version[1]) === 3 && Number(version[2]) < 4)) {
			t.skip("tmux 3.4+ required for allow-passthrough=all");
			return;
		}
		const server = ["-L", `pi-tui-${randomUUID()}`, "-f", "/dev/null"];
		const socket = execFileSync("tmux", [...server, "new-session", "-d", "-P", "-F", "#{socket_path},#{pid},0"], {
			encoding: "utf8",
		}).trim();
		try {
			// Change focus to another pane. The probe must still query Pi's own pane.
			execFileSync("tmux", [...server, "split-window", "-t", "%0"]);
			withEnv({ TMUX: socket, TMUX_PANE: "%0", KITTY_WINDOW_ID: "1" }, () => {
				for (const value of ["on", "all", "off"]) {
					execFileSync("tmux", [...server, "set-option", "-p", "-t", "%0", "allow-passthrough", value]);
					const caps = detectCapabilities();
					assert.equal(caps.images, value === "off" ? null : "kitty");
					assert.equal(caps.tmuxPassthrough, value === "off" ? undefined : true);
					assert.equal(caps.tmuxPassthroughAll === true, value === "all");
				}
			});
		} finally {
			execFileSync("tmux", [...server, "kill-server"]);
		}
	});

	it("selects Kitty placeholders only when tmux passes graphics through to a capable client", () => {
		const detect = (env: Record<string, string | undefined>, passthrough = true, sixel = true) =>
			withEnv({ TERM: "tmux-256color", ...env }, () =>
				detectCapabilities(() => ({ hyperlinks: true, sixel, passthrough })),
			);
		for (const env of [
			{ KITTY_WINDOW_ID: "42" },
			{ TERM_PROGRAM: "kitty" },
			{ GHOSTTY_RESOURCES_DIR: "/ghostty" },
			{ TERM_PROGRAM: "ghostty" },
			{ TMUX: "socket", TERM: "xterm-ghostty" },
			{ POCKETMUX: "1" },
			{ TERM_PROGRAM: "PocketMux" },
			{ TERM_PROGRAM: "iterm.app", TERM_PROGRAM_VERSION: "3.6.7" },
			{ LC_TERMINAL: "iTerm2", LC_TERMINAL_VERSION: "3.10.0" },
			{
				ITERM_SESSION_ID: "session",
				LC_TERMINAL_VERSION: "3.6.7",
				TERM_PROGRAM: "tmux",
				TERM_PROGRAM_VERSION: "3.4",
			},
		] satisfies Record<string, string>[]) {
			const caps = detect(env);
			assert.deepStrictEqual(caps, {
				images: "kitty",
				kittyPlaceholders: true,
				tmuxPassthrough: true,
				hyperlinks: true,
				trueColor: false,
			});
			assert.equal(detect(env, false).images, "sixel");
			assert.equal(detect(env, false, false).images, null);
		}
		assert.equal(detect({ TERM_PROGRAM: "foot" }).images, "sixel");
		assert.equal(detect({ LC_TERMINAL: "iTerm2", LC_TERMINAL_VERSION: "3.5.5" }).images, "sixel");
		assert.equal(detect({ LC_TERMINAL: "iTerm2", LC_TERMINAL_VERSION: "3.6.6" }).images, "sixel");
		assert.equal(detect({ TERM_PROGRAM: "iterm.app", TERM_PROGRAM_VERSION: "3.5.6" }).images, "sixel");
		assert.equal(
			detect({ ITERM_SESSION_ID: "session", TERM_PROGRAM: "tmux", TERM_PROGRAM_VERSION: "3.4" }).images,
			"sixel",
		);
		for (const protocol of ["kitty", "iterm2", "sixel", "none", "0"]) {
			const caps = detect({ KITTY_WINDOW_ID: "1", PI_IMAGE_PROTOCOL: protocol, PI_HYPERLINKS: "1" });
			assert.equal(caps.images, protocol === "none" || protocol === "0" ? null : protocol);
			assert.equal(caps.kittyPlaceholders, protocol === "kitty" ? true : undefined);
		}
	});

	it("enables hyperlinks under tmux when the client forwards them", () => {
		withEnv({ TMUX: "/tmp/tmux-1000/default,1234,0", TERM_PROGRAM: "ghostty" }, () => {
			const caps = detectCapabilities(() => true);
			assert.strictEqual(caps.hyperlinks, true);
			assert.strictEqual(caps.images, null);
		});
	});

	it("disables hyperlinks under tmux when the client does not forward them", () => {
		withEnv({ TMUX: "/tmp/tmux-1000/default,1234,0", TERM_PROGRAM: "ghostty" }, () => {
			const caps = detectCapabilities(() => false);
			assert.strictEqual(caps.hyperlinks, false);
			assert.strictEqual(caps.images, null);
		});
	});

	it("checks tmux capability when TERM starts with 'tmux'", () => {
		withEnv({ TERM: "tmux-256color", TERM_PROGRAM: "iterm.app" }, () => {
			const caps = detectCapabilities(() => true);
			assert.strictEqual(caps.hyperlinks, true);
			assert.strictEqual(caps.images, null);

			const caps2 = detectCapabilities(() => false);
			assert.strictEqual(caps2.hyperlinks, false);
		});
	});

	it("forces hyperlinks: false when TERM starts with 'screen'", () => {
		withEnv({ TERM: "screen-256color" }, () => {
			const caps = detectCapabilities();
			assert.strictEqual(caps.hyperlinks, false);
			assert.strictEqual(caps.images, null);
		});
	});

	// #10618
	it("ignores an inherited COLORTERM under screen", () => {
		withEnv({ TERM: "screen.xterm-256color", COLORTERM: "truecolor" }, () => {
			assert.strictEqual(detectCapabilities().trueColor, false);
		});
		// A direct-color terminfo entry is set inside screen, so it still counts.
		withEnv({ TERM: "screen-direct" }, () => {
			assert.strictEqual(detectCapabilities().trueColor, true);
		});
	});

	// #10573
	it("enables hyperlinks and Kitty images for Herdr", () => {
		withEnv({ TERM_PROGRAM: "herdr", TERM: "xterm-256color", COLORTERM: "truecolor", KITTY_WINDOW_ID: "1" }, () => {
			const caps = detectCapabilities();
			assert.strictEqual(caps.hyperlinks, true);
			assert.strictEqual(caps.images, "kitty");
			assert.strictEqual(caps.trueColor, true);
		});
		withEnv({ TERM_PROGRAM: "herdr", PI_HYPERLINKS: "0" }, () => {
			assert.strictEqual(detectCapabilities().hyperlinks, false);
		});
	});

	// #11131
	it("enables hyperlinks without images for Rex", () => {
		withEnv({ TERM_PROGRAM: "rex", TERM: "xterm-256color", KITTY_WINDOW_ID: "1" }, () => {
			const caps = detectCapabilities();
			assert.strictEqual(caps.hyperlinks, true);
			assert.strictEqual(caps.images, "kitty");
			assert.strictEqual(caps.trueColor, true);
		});
		withEnv({ TERM_PROGRAM: "rex", PI_HYPERLINKS: "0" }, () => {
			assert.strictEqual(detectCapabilities().hyperlinks, false);
		});
	});

	it("keeps images disabled for Orca without an image capability signal", () => {
		withEnv({ TERM_PROGRAM: "Orca" }, () => {
			const caps = detectCapabilities();
			assert.strictEqual(caps.images, null);
		});
	});

	it("enables images and hyperlinks for Orca advertising Kitty support", () => {
		withEnv({ TERM_PROGRAM: "Orca", ORCA_IMAGE_PROTOCOL: "kitty" }, () => {
			const caps = detectCapabilities();
			assert.strictEqual(caps.images, "kitty");
			assert.strictEqual(caps.trueColor, true);
			assert.strictEqual(caps.hyperlinks, true);
		});
	});

	it("enables hyperlinks for Ghostty", () => {
		withEnv({ TERM_PROGRAM: "ghostty" }, () => {
			const caps = detectCapabilities();
			assert.strictEqual(caps.hyperlinks, true);
		});
	});

	it("does not disable Ghostty images solely because cmux is present", () => {
		withEnv({ TERM_PROGRAM: "ghostty", CMUX_WORKSPACE_ID: "workspace" }, () => {
			const caps = detectCapabilities();
			assert.strictEqual(caps.images, "kitty");
			assert.strictEqual(caps.hyperlinks, true);
		});
	});

	it("enables hyperlinks for Kitty", () => {
		withEnv({ KITTY_WINDOW_ID: "1" }, () => {
			const caps = detectCapabilities();
			assert.strictEqual(caps.hyperlinks, true);
		});
	});

	it("enables hyperlinks for WezTerm", () => {
		withEnv({ WEZTERM_PANE: "0" }, () => {
			const caps = detectCapabilities();
			assert.strictEqual(caps.hyperlinks, true);
		});
	});

	it("enables images and hyperlinks for Warp via TERM_PROGRAM", () => {
		withEnv({ TERM_PROGRAM: "WarpTerminal" }, () => {
			const caps = detectCapabilities();
			assert.strictEqual(caps.images, "kitty");
			assert.strictEqual(caps.trueColor, true);
			assert.strictEqual(caps.hyperlinks, true);
		});
	});

	it("enables images and hyperlinks for Warp via WARP_SESSION_ID", () => {
		withEnv({ WARP_SESSION_ID: "some-session-id" }, () => {
			const caps = detectCapabilities();
			assert.strictEqual(caps.images, "kitty");
			assert.strictEqual(caps.trueColor, true);
			assert.strictEqual(caps.hyperlinks, true);
		});
	});

	it("enables images and hyperlinks for Warp via WARP_TERMINAL_SESSION_UUID", () => {
		withEnv({ WARP_TERMINAL_SESSION_UUID: "d0e1a2e5-7ca7-44cd-9037-ac7222011161" }, () => {
			const caps = detectCapabilities();
			assert.strictEqual(caps.images, "kitty");
			assert.strictEqual(caps.trueColor, true);
			assert.strictEqual(caps.hyperlinks, true);
		});
	});

	it("disables images for Warp inside tmux", () => {
		withEnv(
			{
				TERM_PROGRAM: "WarpTerminal",
				TMUX: "/tmp/tmux-1000/default,1234,0",
				TERM: "tmux-256color",
			},
			() => {
				const caps = detectCapabilities(() => true);
				assert.strictEqual(caps.images, null);
				assert.strictEqual(caps.hyperlinks, true);
			},
		);
	});

	it("enables hyperlinks for iTerm2", () => {
		withEnv({ TERM_PROGRAM: "iterm.app" }, () => {
			const caps = detectCapabilities();
			assert.strictEqual(caps.hyperlinks, true);
		});
	});

	it("enables hyperlinks for VSCode", () => {
		withEnv({ TERM_PROGRAM: "vscode" }, () => {
			const caps = detectCapabilities();
			assert.strictEqual(caps.hyperlinks, true);
		});
	});

	it("enables hyperlinks for Alacritty without TERM_PROGRAM", () => {
		withEnv({ TERM: "alacritty", COLORTERM: "truecolor" }, () => {
			assert.deepStrictEqual(detectCapabilities(), { images: null, trueColor: true, hyperlinks: true });
		});
		withEnv({ TERM: "xterm-256color", COLORTERM: "truecolor", ALACRITTY_WINDOW_ID: "1" }, () => {
			assert.deepStrictEqual(detectCapabilities(), { images: null, trueColor: true, hyperlinks: true });
		});
	});

	it("enables Alacritty capabilities for Zed", () => {
		withEnv({ TERM_PROGRAM: "zed" }, () => {
			assert.deepStrictEqual(detectCapabilities(), { images: null, trueColor: true, hyperlinks: true });
		});
	});

	it("enables truecolor and hyperlinks for Windows Terminal outside multiplexers", () => {
		withEnv({ WT_SESSION: "session", TERM: "xterm-256color" }, () => {
			const caps = detectCapabilities();
			assert.strictEqual(caps.trueColor, true);
			assert.strictEqual(caps.hyperlinks, true);
			assert.strictEqual(caps.images, null);
		});
	});

	it("enables truecolor without hyperlinks for JetBrains terminal", () => {
		withEnv({ TERMINAL_EMULATOR: "JetBrains-JediTerm", TERM: "xterm-256color" }, () => {
			const caps = detectCapabilities();
			assert.strictEqual(caps.trueColor, true);
			assert.strictEqual(caps.hyperlinks, false);
			assert.strictEqual(caps.images, null);
		});
	});

	it("does not inherit Windows Terminal truecolor through tmux", () => {
		withEnv({ WT_SESSION: "session", TMUX: "/tmp/tmux-1000/default,1234,0", TERM: "tmux-256color" }, () => {
			const caps = detectCapabilities(() => false);
			assert.strictEqual(caps.trueColor, false);
			assert.strictEqual(caps.hyperlinks, false);
			assert.strictEqual(caps.images, null);
		});
	});

	it("trusts explicit truecolor hints through tmux", () => {
		withEnv({ COLORTERM: "truecolor", TMUX: "/tmp/tmux-1000/default,1234,0", TERM: "tmux-256color" }, () => {
			const caps = detectCapabilities(() => false);
			assert.strictEqual(caps.trueColor, true);
			assert.strictEqual(caps.hyperlinks, false);
			assert.strictEqual(caps.images, null);
		});
	});

	it("detects truecolor from direct-color TERM values", () => {
		withEnv({ TERM: "xterm-direct" }, () => {
			assert.strictEqual(detectCapabilities(() => false).trueColor, true);
		});
	});

	it("detects Ghostty, Kitty, PocketMux, and iTerm2 3.6.7+ placeholders from pane-scoped tmux clients even with empty env", () => {
		const baseEnv = { TMUX: "/tmp/tmux-501/default,1234,26", TMUX_PANE: "%42", TERM: "tmux-256color" };
		const ghosttyOutput = [
			"PANE\t$26\t1\t16x36\tall",
			"CLIENT\t$26\txterm-ghostty\tghostty 1.4.0\t256,bpaste,clipboard,hyperlinks,extkeys,focus,RGB,sync,title\tattached,focused,UTF-8",
		].join("\n");
		const ghosttyCaps = withEnv(baseEnv, () => detectCapabilities(() => parseTmuxProbeOutput(ghosttyOutput)));
		assert.deepStrictEqual(ghosttyCaps, {
			images: "kitty",
			kittyPlaceholders: true,
			tmuxPassthrough: true,
			tmuxPassthroughAll: true,
			trueColor: false,
			hyperlinks: true,
		});

		const kittyOutput = [
			"PANE\t$26\t1\t10x20\ton",
			"CLIENT\t$26\txterm-kitty\tkitty(0.40.1)\t256,hyperlinks,RGB\tattached,focused,UTF-8",
		].join("\n");
		assert.deepStrictEqual(
			withEnv(baseEnv, () => detectCapabilities(() => parseTmuxProbeOutput(kittyOutput))),
			{
				images: "kitty",
				kittyPlaceholders: true,
				tmuxPassthrough: true,
				trueColor: false,
				hyperlinks: true,
			},
		);

		const iTermNewOutput = [
			"PANE\t$26\t1\t10x20\tall",
			"CLIENT\t$26\txterm-256color\tiTerm2 3.7.9\t256,hyperlinks,sixel,RGB\tattached,focused,UTF-8",
		].join("\n");
		assert.equal(
			withEnv(baseEnv, () => detectCapabilities(() => parseTmuxProbeOutput(iTermNewOutput))).images,
			"kitty",
		);

		// iTerm2 3.6.6 does not support Kitty virtual placeholders; falls back to Sixel only because client advertises sixel.
		const iTermOldOutput = [
			"PANE\t$26\t1\t10x20\tall",
			"CLIENT\t$26\txterm-256color\tiTerm2 3.6.6\t256,hyperlinks,sixel,RGB\tattached,focused,UTF-8",
		].join("\n");
		assert.equal(
			withEnv(baseEnv, () => detectCapabilities(() => parseTmuxProbeOutput(iTermOldOutput))).images,
			"sixel",
		);

		// Ghostty with allow-passthrough off must fall back to null, NEVER sixel (no `sixel` feature).
		const ghosttyNoPassthrough = [
			"PANE\t$26\t1\t16x36\toff",
			"CLIENT\t$26\txterm-ghostty\tghostty 1.4.0\t256,hyperlinks,RGB\tattached,focused,UTF-8",
		].join("\n");
		assert.equal(
			withEnv(baseEnv, () => detectCapabilities(() => parseTmuxProbeOutput(ghosttyNoPassthrough))).images,
			null,
		);

		// WezTerm does not support Kitty Unicode placeholders; uses Sixel only when advertised, else null.
		const weztermNoSixel = [
			"PANE\t$26\t1\t10x20\tall",
			"CLIENT\t$26\twezterm\tWezTerm 20240203\t256,hyperlinks,RGB\tattached,focused,UTF-8",
		].join("\n");
		assert.equal(withEnv(baseEnv, () => detectCapabilities(() => parseTmuxProbeOutput(weztermNoSixel))).images, null);
		const weztermWithSixel = [
			"PANE\t$26\t1\t10x20\tall",
			"CLIENT\t$26\twezterm\tWezTerm 20240203\t256,hyperlinks,sixel,RGB\tattached,focused,UTF-8",
		].join("\n");
		assert.equal(
			withEnv(baseEnv, () => detectCapabilities(() => parseTmuxProbeOutput(weztermWithSixel))).images,
			"sixel",
		);
	});

	it("excludes foreign-session clients, control-mode watchers, mixed non-sixel clients, and stale outer env vars", () => {
		const baseEnv = { TMUX: "/tmp/tmux-501/default,1234,2", TMUX_PANE: "%2", TERM: "tmux-256color" };

		// Detached pane $2 must ignore another session's ($26) Sixel-capable client.
		const foreignClientOutput = [
			"PANE\t$2\t1\t16x32\tall",
			"CLIENT\t$26\txterm-256color\tiTerm2 3.5.5\t256,hyperlinks,sixel,RGB\tattached,focused,UTF-8",
		].join("\n");
		const detachedCaps = withEnv(baseEnv, () => detectCapabilities(() => parseTmuxProbeOutput(foreignClientOutput)));
		assert.strictEqual(detachedCaps.images, null);
		assert.strictEqual(detachedCaps.hyperlinks, false);

		// PocketMux hidden control-mode / no-output watcher must not block Ghostty Kitty placeholders.
		const ghosttyWithControlWatcher = [
			"PANE\t$2\t1\t16x36\tall",
			"CLIENT\t$2\txterm-ghostty\tghostty 1.4.0\t256,hyperlinks,RGB\tattached,focused,UTF-8",
			"CLIENT\t$2\t\t\t\tattached,control-mode,ignore-size,no-output,UTF-8",
		].join("\n");
		const ghosttyWatchedCaps = withEnv(baseEnv, () =>
			detectCapabilities(() => parseTmuxProbeOutput(ghosttyWithControlWatcher)),
		);
		assert.strictEqual(ghosttyWatchedCaps.images, "kitty");
		assert.strictEqual(ghosttyWatchedCaps.kittyPlaceholders, true);

		// Multiple display clients where one lacks `sixel` and one lacks Kitty placeholders must fall back to null.
		const mixedClients = [
			"PANE\t$2\t1\t16x36\tall",
			"CLIENT\t$2\txterm-ghostty\tghostty 1.4.0\t256,hyperlinks,RGB\tattached,focused,UTF-8",
			"CLIENT\t$2\txterm-256color\tiTerm2 3.5.5\t256,hyperlinks,sixel,RGB\tattached,UTF-8",
		].join("\n");
		assert.strictEqual(
			withEnv(baseEnv, () => detectCapabilities(() => parseTmuxProbeOutput(mixedClients))).images,
			null,
		);

		// Stale GHOSTTY_RESOURCES_DIR in pane env must not override an attached non-capable client (e.g. Terminal.app).
		const terminalAppOutput = [
			"PANE\t$2\t1\t10x20\tall",
			"CLIENT\t$2\txterm-256color\tApple_Terminal\t256,title\tattached,focused,UTF-8",
		].join("\n");
		assert.strictEqual(
			withEnv({ ...baseEnv, GHOSTTY_RESOURCES_DIR: "/ghostty", TERM_PROGRAM: "ghostty" }, () =>
				detectCapabilities(() => parseTmuxProbeOutput(terminalAppOutput)),
			).images,
			null,
		);
	});

	it("never emits Sixel for a detached real tmux pane with empty outer env", async (t) => {
		const version = spawnSync("tmux", ["-V"], { encoding: "utf8" }).stdout?.match(/tmux (\d+)\.(\d+)/);
		if (!version || Number(version[1]) < 3 || (Number(version[1]) === 3 && Number(version[2]) < 4)) {
			t.skip("tmux 3.4+ required");
			return;
		}
		const server = ["-L", `pi-tui-detached-${randomUUID()}`, "-f", "/dev/null"];
		const socket = execFileSync("tmux", [...server, "new-session", "-d", "-P", "-F", "#{socket_path},#{pid},0"], {
			encoding: "utf8",
		}).trim();
		try {
			execFileSync("tmux", [...server, "set-option", "-g", "allow-passthrough", "all"]);
			execFileSync("tmux", [...server, "split-window", "-d", "-t", "%0"]);
			const caps = withEnv({ TMUX: socket, TMUX_PANE: "%0", TERM: "tmux-256color" }, () => detectCapabilities());
			assert.strictEqual(caps.images, null);
			const activeSnapshot = await withEnv({ TMUX: socket, TMUX_PANE: "%0", TERM: "tmux-256color" }, () =>
				probeTmuxCapabilitiesAsync(),
			);
			assert.deepStrictEqual(activeSnapshot.clients, []);
			assert.strictEqual(activeSnapshot.windowActiveClients, 0);
			assert.strictEqual(activeSnapshot.paneActive, true);
			const inactiveSnapshot = await withEnv({ TMUX: socket, TMUX_PANE: "%1", TERM: "tmux-256color" }, () =>
				probeTmuxCapabilitiesAsync(),
			);
			assert.strictEqual(inactiveSnapshot.windowActiveClients, 0);
			assert.strictEqual(inactiveSnapshot.paneActive, false);
		} finally {
			execFileSync("tmux", [...server, "kill-server"]);
		}
	});

	it("parses optional windowActiveClients and paneActive fields in parseTmuxProbeOutput", () => {
		const legacy = parseTmuxProbeOutput("PANE\t$2\t1\t9x18\tall\n");
		assert.strictEqual(legacy.windowActiveClients, undefined);
		assert.strictEqual(legacy.paneActive, undefined);

		const hidden = parseTmuxProbeOutput("PANE\t$2\t1\t9x18\tall\t0\t0\n");
		assert.strictEqual(hidden.windowActiveClients, 0);
		assert.strictEqual(hidden.paneActive, false);

		const visible = parseTmuxProbeOutput("PANE\t$2\t1\t9x18\tall\t2\t1\n");
		assert.strictEqual(visible.windowActiveClients, 2);
		assert.strictEqual(visible.paneActive, true);
	});

	it("refreshes tmux capabilities dynamically with resize throttling and change listeners", (t) => {
		const iTermSixel = parseTmuxProbeOutput(
			[
				"PANE\t$2\t1\t10x20\tall",
				"CLIENT\t$2\txterm-256color\tiTerm2 3.5.5\t256,hyperlinks,sixel,RGB\tattached,focused,UTF-8",
			].join("\n"),
		);
		const ghostty = parseTmuxProbeOutput(
			[
				"PANE\t$2\t1\t16x36\tall",
				"CLIENT\t$2\txterm-ghostty\tghostty 1.4.0\t256,hyperlinks,RGB\tattached,focused,UTF-8",
			].join("\n"),
		);
		let current = iTermSixel;
		let probeCalls = 0;
		const probe = () => {
			probeCalls++;
			return current;
		};
		const observed: Array<string | null> = [];
		const unsubscribe = onCapabilitiesChange((caps) => observed.push(caps.images));
		resetCapabilitiesCache();
		t.after(() => {
			unsubscribe();
			resetCapabilitiesCache();
		});

		withEnv({ TMUX: "/tmp/tmux-501/default,1234,2", TMUX_PANE: "%2", TERM: "tmux-256color" }, () => {
			const seeded = refreshCapabilities({ force: true, tmuxProbe: probe });
			assert.strictEqual(seeded.capabilities.images, "sixel");
			assert.strictEqual(seeded.changed, false);
			assert.strictEqual(probeCalls, 1);

			// First non-forced refresh right after startup is not blocked by throttle.
			current = ghostty;
			const switched = refreshCapabilities({ force: false, minIntervalMs: 5000, tmuxProbe: probe });
			assert.strictEqual(switched.changed, true);
			assert.strictEqual(switched.cellDimensionsChanged, true);
			assert.strictEqual(switched.capabilities.images, "kitty");
			assert.strictEqual(switched.capabilities.kittyPlaceholders, true);
			assert.strictEqual(probeCalls, 2);
			assert.deepStrictEqual(observed, ["kitty"]);

			// Immediate burst non-forced refresh is throttled.
			current = iTermSixel;
			const throttled = refreshCapabilities({ force: false, minIntervalMs: 5000, tmuxProbe: probe });
			assert.strictEqual(throttled.changed, false);
			assert.strictEqual(probeCalls, 2);

			// Forced refresh (e.g. FOCUS_IN) bypasses throttle.
			const forced = refreshCapabilities({ force: true, minIntervalMs: 5000, tmuxProbe: probe });
			assert.strictEqual(forced.changed, true);
			assert.strictEqual(forced.capabilities.images, "sixel");
			assert.strictEqual(probeCalls, 3);
			assert.deepStrictEqual(observed, ["kitty", "sixel"]);
		});
	});

	it("invalidates Image cached lines and encoded payload when image protocol changes at the same width", (t) => {
		const base64Png =
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
		setSixelEncoder(() => '\x1bP0;1q"1;1;9;18#0;2;0;0;0#0~\x1b\\');
		t.after(() => {
			setSixelEncoder(undefined);
			resetCapabilitiesCache();
		});

		const image = new Image(
			base64Png,
			"image/png",
			{ fallbackColor: String },
			{ imageId: 77, filename: "plan.png" },
			{ widthPx: 9, heightPx: 18 },
		);

		setCapabilities({ images: "sixel", trueColor: true, hyperlinks: true });
		const sixelLines = image.render(40);
		assert.ok(sixelLines.some(isSixelImageLine), "renders Sixel DCS initially");

		// Switch to Kitty placeholders at the exact same width without calling invalidate().
		setCapabilities({
			images: "kitty",
			kittyPlaceholders: true,
			tmuxPassthrough: true,
			trueColor: true,
			hyperlinks: true,
		});
		const kittyLines = image.render(40);
		assert.ok(!kittyLines.some(isSixelImageLine), "must not return cached Sixel DCS after switching to Kitty");
		assert.ok(
			kittyLines.some((line) => line.includes("\u{10eeee}")),
			"must re-render Kitty Unicode placeholders",
		);

		// Switch to non-image terminal -> clean text fallback, zero Sixel DCS or placeholders.
		setCapabilities({ images: null, trueColor: true, hyperlinks: false });
		const fallbackLines = image.render(40);
		assert.ok(!fallbackLines.some(isSixelImageLine), "must not emit Sixel DCS on text-only terminal");
		assert.ok(!fallbackLines.some((line) => line.includes("\u{10eeee}")), "must not emit Kitty placeholders");
		assert.ok(fallbackLines[0]?.includes("plan.png"), "must render text fallback");
	});
});

describe("iTerm2 image encoding", () => {
	it("includes the decoded payload size in OSC 1337 metadata", () => {
		const sequence = encodeITerm2("AAAA", { width: 2, height: "auto" });
		assert.strictEqual(sequence, "\x1b]1337;File=inline=1;size=3;width=2;height=auto:AAAA\x07");
	});
});

describe("Kitty image IDs", () => {
	// #12548: Konsole parses keys as signed 32-bit integers and reads larger IDs as 0.
	it("allocates IDs that fit a signed 32-bit integer", (t) => {
		t.mock.method(Math, "random", () => 0.999999999999);
		assert.strictEqual(allocateImageId(), 0x7fffffff);
		t.mock.method(Math, "random", () => 0);
		assert.strictEqual(allocateImageId(), 1);
	});
});

describe("Kitty image cursor movement", () => {
	it("can request no terminal-side cursor movement", () => {
		const sequence = encodeKitty("AAAA", { columns: 2, rows: 2, moveCursor: false });
		assert.ok(sequence.startsWith("\x1b_Ga=T,f=100,q=2,C=1,c=2,r=2;"));
	});

	it("reads explicit placement rows without registered metadata", () => {
		const sequence = encodeKitty("AAAA", { columns: 2, rows: 3, moveCursor: false });
		assert.strictEqual(getKittyImagePlacementRows(sequence), 3);
	});

	it("batches Kitty Unicode upload chunks and deletions into bounded tmux passthrough envelopes", () => {
		const first = "A".repeat(4096);
		const second = "B".repeat(4096);
		assert.equal(
			encodeKittyUnicodeUpload(`${first + second}CCCC`, 42, 7, 2, true),
			"\x1bPtmux;\x1b\x1b_Ga=T,U=1,f=100,q=2,c=7,r=2,i=42,m=1;" +
				first +
				"\x1b\x1b\\" +
				"\x1b\x1b_Gq=2,m=1;" +
				second +
				"\x1b\x1b\\" +
				"\x1b\x1b_Gq=2,m=0;CCCC\x1b\x1b\\\x1b\\",
		);
		// Large uploads exceeding MAX_TMUX_PASSTHROUGH_BYTES split cleanly on chunk boundaries.
		const largeBase64 = "A".repeat(MAX_TMUX_PASSTHROUGH_BYTES + 16_384);
		const largeEncoded = encodeKittyUnicodeUpload(largeBase64, 42, 7, 2, true);
		const envelopes = largeEncoded.split("\x1bPtmux;").slice(1);
		assert.equal(envelopes.length, 2);
		for (const envelope of envelopes) {
			assert.ok(envelope.endsWith("\x1b\\"), "every envelope ends with DCS ST");
			const body = envelope.slice(0, -2);
			assert.ok("tmux;".length + body.length <= MAX_TMUX_PASSTHROUGH_BYTES, "envelope stays within tmux DCS cap");
			assert.ok(body.startsWith("\x1b\x1b_G") && body.endsWith("\x1b\x1b\\"), "split falls on complete APC chunk");
		}
		assert.equal(
			encodeKitty(`${first}CCCC`, { columns: 2, rows: 2, imageId: 7, moveCursor: false }),
			`\x1b_Ga=T,f=100,q=2,C=1,c=2,r=2,i=7,m=1;${first}\x1b\\\x1b_Gq=2,m=0;CCCC\x1b\\`,
		);
		assert.equal(
			encodeKittyUnicodeUpload("AAAA", 42, 3, 2, false),
			"\x1b_Ga=T,U=1,f=100,q=2,c=3,r=2,i=42;AAAA\x1b\\",
		);
		assert.equal(deleteKittyUnicodeImage(42, true), "\x1bPtmux;\x1b\x1b_Ga=d,d=I,i=42,q=2\x1b\x1b\\\x1b\\");
		assert.equal(
			deleteKittyUnicodeImages([42, 43], true),
			"\x1bPtmux;\x1b\x1b_Ga=d,d=I,i=42,q=2\x1b\x1b\\\x1b\x1b_Ga=d,d=I,i=43,q=2\x1b\x1b\\\x1b\\",
		);
		assert.equal(
			deleteKittyUnicodeImages([42, 43], false),
			"\x1b_Ga=d,d=I,i=42,q=2\x1b\\\x1b_Ga=d,d=I,i=43,q=2\x1b\\",
		);
	});

	it("keeps image coordinates in each sliced cell, including the high byte of a 32-bit ID", () => {
		const cell = "\u{10eeee}";
		for (const [id, high] of [
			[0x123456, "\u0305"],
			[0x02123456, "\u030e"],
		] as const) {
			const rows = renderKittyUnicodePlaceholderLines(id, 3, 2);
			assert.equal(
				rows[1],
				"\x1b[38;2;18;52;86m" +
					cell +
					"\u030d\u0305" +
					high +
					cell +
					"\u030d\u030d" +
					high +
					cell +
					"\u030d\u030e" +
					high +
					"\x1b[39m",
			);
			assert.equal(visibleWidth(rows[1]), 3);
			assert.ok(!isImageLine(rows[1]));
			const overlay = compositeTuiLine(rows[1], "X", 1, 1, 3);
			assert.equal(stripTerminalSequences(overlay), `${cell}\u030d\u0305${high}X${cell}\u030d\u030e${high}`);
		}
		const clipped = renderKittyUnicodePlaceholderLines(42, 300, 300);
		assert.equal(clipped.length, 297);
		assert.equal(visibleWidth(clipped[296]), 297);
		assert.ok(clipped[296].endsWith(`${cell}\u{1d244}\u{1d244}\u0305\x1b[39m`));
	});

	it("can upload an older, still-mounted Image after rendering 257 images", (t) => {
		setCapabilities({ images: "kitty", kittyPlaceholders: true, trueColor: true, hyperlinks: true });
		t.after(resetCapabilitiesCache);
		const images = Array.from(
			{ length: 257 },
			(_, index) =>
				new Image(
					"AAAA",
					"image/png",
					{ fallbackColor: String },
					{ imageId: index + 1, maxWidthCells: 1 },
					{ widthPx: 9, heightPx: 18 },
				),
		);
		for (const image of images) image.render(20);
		assert.ok(prepareKittyUnicodeUploads(images[0].render(20), new Map(), new Set()).includes("i=1;AAAA"));
	});

	it("builds uploads only on demand and allows dropped owners to be collected, including reused IDs", async () => {
		const lines = renderKittyUnicodePlaceholderLines(42, 1, 1);
		const uploaded = new Map<number, CachedKittyImage>();
		const draw = () => prepareKittyUnicodeUploads(lines, uploaded, new Set());
		const owners: object[] = [{}, {}];
		let builds = 0;
		const build = () => String(++builds);
		registerKittyUnicodeImage(owners[0], 42, build, 4, false);
		assert.equal(builds, 0);
		assert.equal(draw(), "1");
		assert.equal(draw(), "");
		assert.equal(builds, 1);
		registerKittyUnicodeImage(owners[1], 42, build, 4, false);
		owners.shift();
		setFlagsFromString("--expose-gc");
		const gc = runInNewContext("gc") as () => void;
		await new Promise<void>((resolve) => setImmediate(resolve));
		gc();
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.equal(draw(), "2", "collecting the old owner must not unregister its replacement");
		owners.pop();
		await new Promise<void>((resolve) => setImmediate(resolve));
		gc();
		uploaded.clear();
		assert.equal(draw(), "", "a screen cannot resurrect a discarded owner's image payload");
	});

	it("suppresses Kitty replies for delete commands", () => {
		assert.strictEqual(deleteKittyImage(42), "\x1b_Ga=d,d=I,i=42,q=2\x1b\\");
		assert.strictEqual(deleteAllKittyImages(), "\x1b_Ga=d,d=A,q=2\x1b\\");
		assert.strictEqual(deleteAllKittyPlacements(), "\x1b_Ga=d,d=a,q=2\x1b\\");
	});

	it("preserves renderImage's default terminal-side cursor movement", () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		try {
			const result = renderImage("AAAA", { widthPx: 20, heightPx: 20 }, { maxWidthCells: 2 });
			assert.ok(result);
			assert.ok(!result.sequence.includes(",C=1,"));
			assert.strictEqual(result.rows, 2);
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("can opt renderImage into no terminal-side cursor movement", () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		try {
			const result = renderImage("AAAA", { widthPx: 20, heightPx: 20 }, { maxWidthCells: 2, moveCursor: false });
			assert.ok(result);
			assert.ok(result.sequence.includes(",C=1,"));
			assert.strictEqual(result.rows, 2);
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("registers metadata and crops a partially visible placement", () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		try {
			const result = renderImage(
				"AAAA",
				{ widthPx: 100, heightPx: 100 },
				{ maxWidthCells: 3, imageId: 42, moveCursor: false },
			);
			assert.ok(result);
			assert.deepStrictEqual(getKittyImageMetadata(result.sequence), {
				imageId: 42,
				columns: 3,
				rows: 3,
				widthPx: 100,
				heightPx: 100,
			});
			assert.ok(cropKittyImageLine(result.sequence, 2, 1).includes("y=66,h=34,r=1"));
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("creates placement-only commands for uploaded and cropped images", () => {
		registerKittyImageMetadata({ imageId: 42, columns: 3, rows: 3, widthPx: 100, heightPx: 100 });
		const transmission = encodeKitty("A".repeat(8192), {
			columns: 3,
			rows: 3,
			imageId: 42,
			moveCursor: false,
		});
		const line = `left ${cropKittyImageLine(transmission, 2, 1)} right`;
		const placement = getKittyImagePlacement(line);
		assert.ok(placement);
		assert.strictEqual(getKittyImagePlacementRows(line), 1);
		assert.strictEqual(placement.transmissionBytes, line.length - "left ".length - " right".length);
		assert.strictEqual(placement.estimatedDecodedBytes, 100 * 100 * 4);
		assert.strictEqual(placement.rows, 1);
		assert.strictEqual(placement.sequence, "\x1b_Ga=p,q=2,C=1,c=3,i=42,y=66,h=34,r=1\x1b\\");
		assert.strictEqual(placement.replacementLine, `left ${placement.sequence} right`);
		assert.ok(!placement.replacementLine.includes("AAAA"));
	});

	it("honors maxHeightCells by reducing rendered width", () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		try {
			const result = renderImage("AAAA", { widthPx: 10, heightPx: 100 }, { maxWidthCells: 10, maxHeightCells: 5 });
			assert.ok(result);
			assert.strictEqual(result.rows, 5);
			assert.ok(result.sequence.includes(",c=1,r=5"));
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("caps Image component height to a square pixel box by default", () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 20 });
		try {
			const image = new Image(
				"AAAA",
				"image/png",
				{ fallbackColor: (value) => value },
				{ maxWidthCells: 10 },
				{ widthPx: 10, heightPx: 100 },
			);
			const lines = image.render(12);
			assert.strictEqual(lines.length, 5);
			assert.ok(lines[0].includes(",c=1,r=5"));
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("places image sequence on first line with empty padding rows", () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		try {
			const image = new Image(
				"AAAA",
				"image/png",
				{ fallbackColor: (value) => value },
				{ maxWidthCells: 2 },
				{ widthPx: 20, heightPx: 20 },
			);
			const lines = image.render(4);
			const imageId = image.getImageId();
			assert.strictEqual(typeof imageId, "number");
			assert.ok(lines[0].startsWith("\x1b_G"));
			assert.ok(lines[0].includes(",C=1,"));
			assert.ok(lines[0].includes(`,i=${imageId}`));
			assert.ok(lines[0].endsWith("\x1b\\"));
			assert.deepStrictEqual(lines.slice(1, lines.length), [""]);
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("truncates long image fallback lines to render width", () => {
		setCapabilities({ images: null, trueColor: false, hyperlinks: false });
		try {
			const longPath = join(
				homedir(),
				"images",
				`${"generated-image-with-a-very-long-absolute-path".repeat(4)}.png`,
			);
			const width = 40;
			const image = new Image(
				"AAAA",
				"image/png",
				{ fallbackColor: (value) => `\x1b[33m${value}\x1b[0m` },
				{ filename: longPath },
				{ widthPx: 1280, heightPx: 720 },
			);
			const lines = image.render(width);
			assert.strictEqual(lines.length, 1);
			assert.ok(
				visibleWidth(lines[0]) <= width,
				`fallback line wider than ${width}: visible=${visibleWidth(lines[0])} raw=${JSON.stringify(lines[0])}`,
			);
			assert.ok(lines[0].includes("..."), "expected ellipsis when truncating long fallback path");
			assert.ok(lines[0].includes("~"), "expected home-shortened path in fallback");
		} finally {
			resetCapabilitiesCache();
		}
	});
});

// #8938: reduce Kitty placement distortion without shrinking iTerm2 reservations.
describe("image cell sizing", () => {
	afterEach(() => {
		resetCapabilitiesCache();
		setCellDimensions({ widthPx: 9, heightPx: 18 });
	});

	describe("Kitty", () => {
		beforeEach(() => {
			setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		});

		it("reserves at least one Kitty row for thin images", () => {
			setCellDimensions({ widthPx: 9, heightPx: 18 });
			const result = renderImage("AAAA", { widthPx: 1200, heightPx: 12 }, { maxWidthCells: 60 });
			assert.ok(result);
			assert.strictEqual(result.rows, 1);
			assert.ok(result.sequence.includes(",c=60,r=1;"));
		});

		it("keeps Kitty placement, reserved lines, and cropping metadata consistent across width changes", () => {
			setCellDimensions({ widthPx: 9, heightPx: 18 });
			const image = new Image(
				"AAAA",
				"image/png",
				{ fallbackColor: (value) => value },
				{ maxWidthCells: 60, imageId: 8938 },
				{ widthPx: 615, heightPx: 86 },
			);
			const lines = image.render(62);
			assert.strictEqual(lines.length, 4);
			assert.deepStrictEqual(lines.slice(1), ["", "", ""]);
			assert.ok(lines[0].includes(",c=60,r=4,i=8938;"));
			assert.deepStrictEqual(getKittyImageMetadata(lines[0]), {
				imageId: 8938,
				columns: 60,
				rows: 4,
				widthPx: 615,
				heightPx: 86,
			});
			const cropped = cropKittyImageLine(lines[0], 1, 2);
			assert.strictEqual(
				getKittyImagePlacement(cropped)?.sequence,
				"\x1b_Ga=p,q=2,C=1,c=60,i=8938,y=21,h=44,r=2\x1b\\",
			);

			const narrowerLines = image.render(32);
			assert.strictEqual(narrowerLines.length, 2);
			assert.ok(narrowerLines[0].includes(",c=30,r=2,i=8938;"));
			assert.strictEqual(getKittyImageMetadata(narrowerLines[0])?.rows, 2);
		});

		it("keeps the ceiling placement when rounding down would increase distortion", () => {
			setCellDimensions({ widthPx: 15, heightPx: 28 });
			const result = renderImage("AAAA", { widthPx: 615, heightPx: 86 }, { maxWidthCells: 60 });
			assert.ok(result);
			assert.strictEqual(result.rows, 5);
			assert.ok(result.sequence.includes(",c=60,r=5;"));
		});

		it("keeps height-limited Kitty columns, reservations, and crop metadata consistent", () => {
			setCellDimensions({ widthPx: 14, heightPx: 28 });
			const image = new Image(
				"AAAA",
				"image/png",
				{ fallbackColor: (value) => value },
				{ maxWidthCells: 30, imageId: 8938 },
				{ widthPx: 400, heightPx: 900 },
			);
			const lines = image.render(32);
			assert.strictEqual(lines.length, 15);
			assert.ok(lines[0].includes(",c=13,r=15,i=8938;"));
			assert.deepStrictEqual(getKittyImageMetadata(lines[0]), {
				imageId: 8938,
				columns: 13,
				rows: 15,
				widthPx: 400,
				heightPx: 900,
			});
			assert.strictEqual(
				getKittyImagePlacement(cropKittyImageLine(lines[0], 1, 2))?.sequence,
				"\x1b_Ga=p,q=2,C=1,c=13,i=8938,y=60,h=120,r=2\x1b\\",
			);
			const narrowerLines = image.render(22);
			assert.strictEqual(narrowerLines.length, 10);
			assert.ok(narrowerLines[0].includes(",c=9,r=10,i=8938;"));
		});

		it("chooses thin Kitty widths by proportions while keeping at least one column", () => {
			setCellDimensions({ widthPx: 1, heightPx: 1 });
			for (const [widthPx, columns] of [
				[1, 1],
				[140, 1],
				[149, 2],
			]) {
				const result = renderImage("AAAA", { widthPx, heightPx: 1000 }, { maxWidthCells: 30, maxHeightCells: 10 });
				assert.ok(result);
				assert.strictEqual(result.columns, columns);
				assert.strictEqual(result.rows, 10);
				assert.ok(result.sequence.includes(`,c=${columns},r=10;`));
			}
		});
	});

	describe("iTerm2", () => {
		beforeEach(() => {
			setCapabilities({ images: "iterm2", trueColor: true, hyperlinks: true });
		});

		it("keeps iTerm2's ceiling width when height-limited", () => {
			setCellDimensions({ widthPx: 14, heightPx: 28 });
			const result = renderImage("AAAA", { widthPx: 400, heightPx: 900 }, { maxWidthCells: 30, maxHeightCells: 15 });
			assert.ok(result);
			assert.strictEqual(result.columns, 14);
			assert.strictEqual(result.rows, 15);
			assert.strictEqual(result.sequence, "\x1b]1337;File=inline=1;size=3;width=14;height=auto:AAAA\x07");
		});

		it("keeps iTerm2's ceiling-based reserved lines and cursor offset", () => {
			setCellDimensions({ widthPx: 9, heightPx: 18 });
			const image = new Image(
				"AAAA",
				"image/png",
				{ fallbackColor: (value) => value },
				{ maxWidthCells: 60 },
				{ widthPx: 615, heightPx: 86 },
			);
			assert.deepStrictEqual(image.render(62), [
				"",
				"",
				"",
				"",
				"\x1b[4A\x1b]1337;File=inline=1;size=3;width=60;height=auto:AAAA\x07",
			]);
		});
	});
});

describe("imageFallback", () => {
	it("shortens home-prefixed absolute paths without hyperlinks", () => {
		setCapabilities({ images: null, trueColor: false, hyperlinks: false });
		try {
			const abs = join(homedir(), ".pi", "agent", "shot.png");
			const result = imageFallback("image/png", { widthPx: 1280, heightPx: 720 }, abs);
			assert.strictEqual(result, "[Image: ~/.pi/agent/shot.png [image/png] 1280x720]");
		} finally {
			resetCapabilitiesCache();
		}
	});

	it("wraps shortened absolute paths in OSC 8 file links when hyperlinks are enabled", () => {
		setCapabilities({ images: null, trueColor: false, hyperlinks: true });
		try {
			const abs = join(homedir(), ".pi", "agent", "shot.png");
			const result = imageFallback("image/png", { widthPx: 10, heightPx: 10 }, abs);
			assert.ok(result.includes("\x1b]8;;file://"), "expected OSC 8 file link");
			assert.ok(
				result.includes(abs.replaceAll("\\", "/")) || result.includes(abs),
				"file URL should target absolute path",
			);
			// Visible text must use ~/... not the expanded home path.
			const visible = result.replace(/\x1b\]8;;.*?\x1b\\/g, "");
			assert.strictEqual(visible, "[Image: ~/.pi/agent/shot.png [image/png] 10x10]");
		} finally {
			resetCapabilitiesCache();
		}
	});

	it("leaves bare basenames unchanged and does not hyperlink them", () => {
		setCapabilities({ images: null, trueColor: false, hyperlinks: true });
		try {
			const result = imageFallback("image/png", { widthPx: 1, heightPx: 1 }, "clankolas.png");
			assert.strictEqual(result, "[Image: clankolas.png [image/png] 1x1]");
			assert.ok(!result.includes("\x1b]8;"), "basename must not be hyperlinked");
		} finally {
			resetCapabilitiesCache();
		}
	});

	it("omits filename segment when not provided", () => {
		setCapabilities({ images: null, trueColor: false, hyperlinks: false });
		try {
			assert.strictEqual(imageFallback("image/png", { widthPx: 8, heightPx: 6 }), "[Image: [image/png] 8x6]");
		} finally {
			resetCapabilitiesCache();
		}
	});
});

// Kitty only accepts PNG (f=100); non-PNG images must be transcoded (#10292)
describe("Image transcoding", () => {
	const jpeg = Buffer.from("jpeg").toString("base64");
	// Minimal PNG header (signature + IHDR) for a 40x10 image. Enough for getPngDimensions.
	const png = Buffer.from("89504e470d0a1a0a0000000d49484452000000280000000a", "hex").toString("base64");
	let calls: string[];
	const render = (data: string, mimeType: string) =>
		new Image(data, mimeType, { fallbackColor: (value) => value }, {}, { widthPx: 20, heightPx: 20 }).render(20);
	const transcode = (data: string) => {
		calls.push(data);
		return data === jpeg ? png : null;
	};

	beforeEach(() => {
		calls = [];
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
	});

	afterEach(() => {
		setImageTranscoder(undefined);
		resetCapabilitiesCache();
		setCellDimensions({ widthPx: 9, heightPx: 18 });
	});

	it("sends converted PNG data sized from the PNG", () => {
		setImageTranscoder(transcode);
		const lines = render(jpeg, "image/jpeg");
		assert.ok(lines[0].includes("f=100") && lines[0].includes(`;${png}\x1b\\`));
		// 40x10 PNG at 18 columns: 5 rows, not the 18 rows of the 20x20 source dimensions.
		assert.strictEqual(lines.length, 5);
	});

	it("renders a text fallback until a working transcoder is registered", () => {
		const image = new Image(jpeg, "image/jpeg", { fallbackColor: (value) => value });
		assert.match(image.render(80)[0], /^\[Image: \[image\/jpeg\]/);
		setImageTranscoder(() => null);
		image.invalidate();
		assert.match(image.render(80)[0], /^\[Image: \[image\/jpeg\]/);
		setImageTranscoder(transcode);
		image.invalidate();
		assert.ok(image.render(80)[0].includes("\x1b_G"));
	});

	it("reuses conversion across components at the same pixel box and re-encodes at another size", () => {
		setImageTranscoder(transcode);
		const image = new Image(jpeg, "image/jpeg", { fallbackColor: String }, {}, { widthPx: 20, heightPx: 20 });
		image.render(20);
		render(jpeg, "image/jpeg"); // New instance hits the shared cache.
		for (let i = 0; i < MAX_ENCODED_IMAGE_ENTRIES + 1; i++) render(`other-${i}`, "image/jpeg"); // Evicts the shared entry.
		image.invalidate();
		image.render(20); // Instance keeps its own PNG.
		assert.strictEqual(calls.filter((data) => data === jpeg).length, 1);
		image.render(40);
		assert.strictEqual(calls.filter((data) => data === jpeg).length, 2);
	});

	it("does not convert PNG data or iTerm2 output", () => {
		setImageTranscoder(transcode);
		assert.ok(render(png, "image/png")[0].includes(`;${png}\x1b\\`));
		setCapabilities({ images: "iterm2", trueColor: true, hyperlinks: true });
		assert.ok(render(jpeg, "image/jpeg").at(-1)?.endsWith(`:${jpeg}\x07`));
		assert.deepStrictEqual(calls, []);
	});

	it("evicts shared PNG cache entries when cumulative result size exceeds MAX_ENCODED_IMAGE_CHARS", () => {
		// With compact hash keys, the key contribution is constant (~50 chars).
		// Use large result values to trigger the character-size eviction budget.
		const resultCharsPerEntry = Math.ceil(MAX_ENCODED_IMAGE_CHARS / 3);
		const largeResult = "B".repeat(resultCharsPerEntry);
		let transcodeCount = 0;
		setImageTranscoder((data) => {
			transcodeCount++;
			return data.startsWith("large-") ? largeResult : null;
		});

		render("large-0", "image/jpeg");
		render("large-0", "image/jpeg"); // Hits cache.
		assert.strictEqual(transcodeCount, 1);

		render("large-1", "image/jpeg");
		render("large-2", "image/jpeg");
		render("large-3", "image/jpeg"); // 4 entries × resultCharsPerEntry > MAX_ENCODED_IMAGE_CHARS → evicts large-0.
		assert.strictEqual(transcodeCount, 4);

		render("large-0", "image/jpeg"); // Evicted by byte budget, so transcoded again.
		assert.strictEqual(transcodeCount, 5);
	});
});

describe("asynchronous Image rendering", () => {
	afterEach(() => {
		setAsyncImageTranscoder(undefined);
		setAsyncSixelEncoder(undefined);
		setImageTranscoder(undefined);
		setSixelEncoder(undefined);
		resetCapabilitiesCache();
	});

	it("prints the encoded final transcript when the terminal resizes during the first encode", async () => {
		const terminal = new VirtualTerminal(80, 12);
		const writes: string[] = [];
		const write = terminal.write.bind(terminal);
		terminal.write = (data) => {
			writes.push(data);
			write(data);
		};
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
		const requestedWidths: number[] = [];
		setAsyncImageTranscoder(async (_data, _mimeType, maxWidth) => {
			requestedWidths.push(maxWidth ?? 0);
			if (requestedWidths.length === 1) terminal.resize(20, 12);
			return png;
		});
		const tui = new TuiMainScreen(terminal);
		tui.addChild(
			new Image("exit-resize-jpeg", "image/jpeg", { fallbackColor: String }, {}, { widthPx: 1200, heightPx: 600 }),
		);

		await tui.renderFinalTranscript();

		assert.equal(requestedWidths.length, 2);
		assert.ok(requestedWidths[1] < requestedWidths[0]);
		assert.ok(writes.join("").includes("\x1b_G"));
		assert.ok(!writes.join("").includes("[Image:"));
	});

	it("PIF-455: reset drains the old encoder without delivering stale results", async () => {
		const work = Promise.withResolvers<string>();
		setAsyncImageTranscoder(() => work.promise);
		pngEncoding.encode("old", () => assert.fail("stale callback"), "png", "image/png");
		setAsyncImageTranscoder(undefined);
		let drained = false;
		const flush = flushPendingImageEncodings().then(() => {
			drained = true;
		});
		await new Promise<void>((resolve) => setImmediate(resolve));
		try {
			assert.equal(hasPendingImageEncodings(), true);
			assert.equal(drained, false);
		} finally {
			work.resolve("old");
			await flush;
		}
		assert.equal(pngEncoding.peek("old"), undefined);
		assert.equal(hasPendingImageEncodings(), false);
	});

	it("clears deferred pendingEncode when a PNG re-renders wider and fits natively", async (t) => {
		const cellDimensions = getCellDimensions();
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		setCapabilities({ images: "kitty", kittyPlaceholders: false, trueColor: true, hyperlinks: false });
		t.after(() => {
			setCellDimensions(cellDimensions);
		});

		// Minimal PNG header (signature + IHDR) for a 300x100 image.
		const png300x100 = Buffer.from("89504e470d0a1a0a0000000d494844520000012c00000064", "hex").toString("base64");
		let transcodeCalls = 0;
		setAsyncImageTranscoder(async () => {
			transcodeCalls++;
			return png300x100;
		});

		const image = new Image(png300x100, "image/png", { fallbackColor: String }, { imageId: 46 });

		// Narrow offscreen layout (width=22 => maxWidth=20 => 200px < 300px): queues deferred downscale.
		const narrowLines = withDeferredScrollLayout(() => image.render(22));
		assert.match(narrowLines[0]!, /^\[Image:/);
		assert.equal(transcodeCalls, 0);

		// Terminal widens (width=40 => maxWidth=38 => 380px >= 300px): PNG now fits natively without downscaling.
		const wideLines = withDeferredScrollLayout(() => image.render(40));
		assert.ok(wideLines[0]!.includes(`;${png300x100}\x1b\\`), "native PNG renders synchronously");
		assert.equal(transcodeCalls, 0);

		// Entering the viewport must not fire the stale narrow pendingEncode closure.
		image.activateInViewport({ visible: true });
		await flushPendingImageEncodings();
		assert.equal(transcodeCalls, 0, "stale narrow pendingEncode must not run after synchronous native render");
	});

	for (const protocol of ["kitty", "sixel"] as const) {
		it(`reserves rows, shares pending ${protocol} jobs, and reuses results after invalidation`, async (t) => {
			setCapabilities({ images: protocol, trueColor: true, hyperlinks: false });
			const job = Promise.withResolvers<string | null>();
			let calls = 0;
			const encode = () => {
				calls++;
				return job.promise;
			};
			const unexpected = () => assert.fail("async encoder takes precedence");
			setImageTranscoder(unexpected);
			setSixelEncoder(unexpected);
			setAsyncImageTranscoder(encode);
			setAsyncSixelEncoder(encode);
			const ready = Promise.withResolvers<void>();
			t.after(onAsyncImageReady(ready.resolve));
			const make = () =>
				new Image(
					"AAAA",
					"image/jpeg",
					{ fallbackColor: String },
					{ maxWidthCells: 4 },
					{ widthPx: 36, heightPx: 54 },
				);
			const first = make(),
				second = make();
			const placeholder = first.render(30);
			assert.ok(placeholder.length > 1);
			assert.match(placeholder[0]!, /^\[Image:/);
			assert.ok(placeholder.slice(1).every((line) => line === ""));
			assert.deepStrictEqual(second.render(30), placeholder);
			await Promise.resolve();
			assert.equal(calls, 1);
			job.resolve(protocol === "kitty" ? "UE5H" : "\x1bP0;1q#0~~~\x1b\\");
			await ready.promise;
			for (const image of [first, second, make()]) {
				assert.equal(image.render(30).length, placeholder.length);
				assert.ok(isImageLine(image.render(30)[0]!));
				image.invalidate();
				assert.ok(isImageLine(image.render(30)[0]!));
			}
			assert.equal(calls, 1);
		});
	}

	it("collapses a failed Sixel reservation to a single fallback line", async (t) => {
		setCapabilities({ images: "sixel", trueColor: true, hyperlinks: false });
		const completed = Promise.withResolvers<void>();
		t.after(onAsyncImageReady(completed.resolve));
		let calls = 0;
		setAsyncSixelEncoder(async () => {
			calls++;
			return null;
		});
		const image = new Image("bad", "image/png", { fallbackColor: String }, {}, { widthPx: 40, heightPx: 54 });
		assert.ok(image.render(30).length > 1);
		await completed.promise;
		image.invalidate();
		assert.equal(image.render(30).length, 1);
		assert.match(image.render(30)[0]!, /^\[Image:/);
		assert.equal(calls, 1);
	});

	it("ignores replaced jobs and remembers a failed conversion after shared LRU eviction", async (t) => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: false });
		const oldJob = Promise.withResolvers<string | null>();
		setAsyncImageTranscoder(() => oldJob.promise);
		const image = new Image("AAAA", "image/jpeg", { fallbackColor: String }, {}, { widthPx: 10, heightPx: 10 });
		image.render(30);
		await Promise.resolve();
		let calls = 0;
		const completed = Promise.withResolvers<void>();
		let notifications = 0;
		t.after(
			onAsyncImageReady(() => {
				notifications++;
				completed.resolve();
			}),
		);
		// Replace the transcoder (resets generation, clearing image.encoded) so the
		// next render starts a fresh encode that completes with null.
		setAsyncImageTranscoder(async () => {
			calls++;
			return null;
		});
		image.render(30);
		await completed.promise;
		oldJob.resolve("stale");
		await new Promise<void>((resolve) => setImmediate(resolve));
		image.invalidate();
		// Component remembers its own failed result without re-invoking the encoder.
		assert.match(image.render(30)[0]!, /^\[Image:/);
		await Promise.resolve();
		assert.equal(calls, 1);
		assert.equal(notifications, 1);

		// Now verify that the component retains its result even after the shared LRU evicts
		// the key. Fill the LRU through the SAME async encoder (no generation reset) so
		// image.encoded stays intact.
		const evictionCount = MAX_ENCODED_IMAGE_ENTRIES + 1;
		for (let i = 0; i < evictionCount; i++) {
			new Image(`evict${i}`, "image/jpeg", { fallbackColor: String }, {}, { widthPx: 10, heightPx: 10 }).render(30);
		}
		// Flush all pending async encodes and their queueMicrotask notifications.
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.equal(calls, 1 + evictionCount, "all eviction encodes completed");
		const callsAfterEviction = calls;
		// Confirm the original key was truly evicted from the shared LRU.
		// Image("AAAA", jpeg, 10x10) at width=30 with default cells {9,18} produces
		// targetMaxW=252, targetMaxH=252.
		const originalKey = `${createImageContentKey("AAAA")}\x00252x252`;
		assert.equal(pngEncoding.peek(originalKey), undefined, "shared LRU evicted the original key");
		// The component still remembers its own result without re-invoking the encoder.
		image.invalidate();
		assert.match(image.render(30)[0]!, /^\[Image:/);
		await Promise.resolve();
		// No additional encoder calls beyond the eviction fills.
		assert.equal(calls, callsAfterEviction, "component did not re-invoke encoder after shared LRU eviction");
	});

	it("uses compact content-hash keys so identical images coalesce and peek() returns cached results", (t) => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: false });
		const transcoderCalls: string[] = [];
		setImageTranscoder((base64Data) => {
			transcoderCalls.push(base64Data);
			return "encoded";
		});
		t.after(() => setImageTranscoder(undefined));
		const imageA = new Image("AAAA", "image/jpeg", { fallbackColor: String }, {}, { widthPx: 100, heightPx: 100 });
		const imageB = new Image("AAAA", "image/jpeg", { fallbackColor: String }, {}, { widthPx: 100, heightPx: 100 });
		imageA.render(30);
		imageB.render(30);
		// Same base64Data => same content key => transcoder called only once.
		assert.equal(transcoderCalls.length, 1);
		// peek() returns the cached value without encoding.
		// 100x100 image at width=30, cells {9,18}: 28 columns x 14 rows => 252x252 target pixels.
		const key = `${createImageContentKey("AAAA")}\x00252x252`;
		assert.equal(pngEncoding.peek(key), "encoded");
		assert.equal(pngEncoding.peek("nonexistent"), undefined);
		// peek() must not refresh LRU recency: filling the remaining slots then peeking the oldest
		// entry must still evict it when one more entry is inserted.
		for (let i = 0; i < MAX_ENCODED_IMAGE_ENTRIES - 1; i++) {
			new Image(`fill${i}`, "image/jpeg", { fallbackColor: String }, {}, { widthPx: 100, heightPx: 100 }).render(30);
		}
		assert.equal(pngEncoding.peek(key), "encoded");
		new Image("overflow", "image/jpeg", { fallbackColor: String }, {}, { widthPx: 100, heightPx: 100 }).render(30);
		assert.equal(pngEncoding.peek(key), undefined, "peek() must not bump LRU recency");
	});
});

describe("header-only image dimension parsing", () => {
	it("reads JPEG dimensions through fill bytes and standalone markers, but not past EOI", () => {
		const sof = [0xff, 0xff, 0xc0, 0, 8, 8, 0, 42, 0, 80, 1];
		for (const [markers, expected] of [
			[[0xff, 0xff, 0x01, 0xff, 0x00, 0xff, 0xd0, 0xff, 0xd7, 0xff, 0xd8], { widthPx: 80, heightPx: 42 }],
			[[0xff, 0xd9, 0, 2], null],
		] as const) {
			const jpeg = Buffer.from([0xff, 0xd8, ...markers, ...sof]);
			assert.deepStrictEqual(getJpegDimensions(jpeg.toString("base64")), expected);
			assert.deepStrictEqual(
				readImageDimensions("image/jpeg", jpeg.length, (offset, size) => jpeg.subarray(offset, offset + size)),
				expected,
			);
		}
	});

	it("parses PNG, GIF, WebP, and JPEG headers including MIME whitespace and >48 KiB JPEG APP1 segments", () => {
		const pngBytes = Buffer.concat([
			Buffer.from("89504e470d0a1a0a0000000d4948445200000140000000f0", "hex"),
			Buffer.alloc(4096),
		]);
		const wrappedPng = pngBytes.toString("base64").replace(/(.{76})/g, "$1\r\n");
		assert.deepStrictEqual(getPngDimensions(wrappedPng), { widthPx: 320, heightPx: 240 });

		const gifHeader = Buffer.alloc(128);
		gifHeader.write("GIF89a", 0, "ascii");
		gifHeader.writeUInt16LE(640, 6);
		gifHeader.writeUInt16LE(480, 8);
		assert.deepStrictEqual(getGifDimensions(gifHeader.toString("base64")), { widthPx: 640, heightPx: 480 });

		const webpVp8x = Buffer.alloc(128);
		webpVp8x.write("RIFF", 0, "ascii");
		webpVp8x.write("WEBP", 8, "ascii");
		webpVp8x.write("VP8X", 12, "ascii");
		const wMinus1 = 1024 - 1;
		const hMinus1 = 768 - 1;
		webpVp8x[24] = wMinus1 & 0xff;
		webpVp8x[25] = (wMinus1 >> 8) & 0xff;
		webpVp8x[26] = (wMinus1 >> 16) & 0xff;
		webpVp8x[27] = hMinus1 & 0xff;
		webpVp8x[28] = (hMinus1 >> 8) & 0xff;
		webpVp8x[29] = (hMinus1 >> 16) & 0xff;
		assert.deepStrictEqual(getWebpDimensions(webpVp8x.toString("base64")), { widthPx: 1024, heightPx: 768 });

		// Build a JPEG with a 56 KiB APP1 segment ahead of SOF0 so the >48 KiB fallback is exercised.
		const app1PayloadLen = 56 * 1024;
		const app1 = Buffer.alloc(4 + app1PayloadLen);
		app1[0] = 0xff;
		app1[1] = 0xe1;
		app1.writeUInt16BE(app1PayloadLen + 2, 2);
		const sof0 = Buffer.from([
			0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0xe0, 0x02, 0x80, 0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11,
			0x01,
		]);
		const eoi = Buffer.from([0xff, 0xd9]);
		const largeHeaderJpeg = Buffer.concat([Buffer.from([0xff, 0xd8]), app1, sof0, eoi]).toString("base64");
		assert.deepStrictEqual(getJpegDimensions(largeHeaderJpeg), { widthPx: 640, heightPx: 480 });
	});
});

describe("hyperlink", () => {
	it("wraps text in OSC 8 open and close sequences", () => {
		const result = hyperlink("click me", "https://example.com");
		assert.strictEqual(result, "\x1b]8;;https://example.com\x1b\\click me\x1b]8;;\x1b\\");
	});

	it("preserves ANSI styling inside the hyperlink", () => {
		const styled = "\x1b[4m\x1b[34mclick me\x1b[0m";
		const result = hyperlink(styled, "https://example.com");
		assert.ok(result.startsWith("\x1b]8;;https://example.com\x1b\\"));
		assert.ok(result.includes(styled));
		assert.ok(result.endsWith("\x1b]8;;\x1b\\"));
	});

	it("works with empty text", () => {
		const result = hyperlink("", "https://example.com");
		assert.strictEqual(result, "\x1b]8;;https://example.com\x1b\\\x1b]8;;\x1b\\");
	});

	it("works with file:// URIs", () => {
		const result = hyperlink("README.md", "file:///home/user/README.md");
		assert.ok(result.includes("file:///home/user/README.md"));
		assert.ok(result.includes("README.md"));
	});
});

describe("Sixel image protocol", () => {
	afterEach(() => {
		setSixelEncoder(undefined);
		resetCapabilitiesCache();
		setCellDimensions({ widthPx: 9, heightPx: 18 });
	});

	it("detects Sixel DCS sequences without matching non-Sixel DCS replies", () => {
		const sixel = '\x1bP0;1q"1;1;12;12#0;2;100;0;0#0~~~-~~~\x1b\\';
		assert.strictEqual(isImageLine(sixel), true);
		assert.strictEqual(isSixelImageLine(sixel), true);
		assert.strictEqual(isImageLine(`prefix ${sixel} suffix`), true);
		assert.strictEqual(stripImageSequences(`prefix ${sixel} suffix`), "prefix  suffix");

		assert.strictEqual(isImageLine("\x1bP>|iTerm2 3.7.9\x1b\\"), false);
		assert.strictEqual(isImageLine("\x1bP+q544e\x1b\\"), false);
		assert.strictEqual(isImageLine("\x1bPtmux;\x1b\x1b]0;title\x07\x1b\\"), false);
	});

	it("detects Sixel capability via tmux probe, native terminals, and PI_IMAGE_PROTOCOL", () => {
		withEnv({ TMUX: "/tmp/tmux-501/default,123,0" }, () => {
			const caps = detectCapabilities(() => ({
				hyperlinks: true,
				sixel: true,
				cellDimensions: { widthPx: 16, heightPx: 36 },
			}));
			assert.deepStrictEqual(caps, { images: "sixel", trueColor: false, hyperlinks: true });
			assert.deepStrictEqual(getCellDimensions(), { widthPx: 16, heightPx: 36 });
		});

		withEnv({ TMUX: "/tmp/tmux-501/default,123,0" }, () => {
			const caps = detectCapabilities(() => ({ hyperlinks: true, sixel: false }));
			assert.deepStrictEqual(caps, { images: null, trueColor: false, hyperlinks: true });
		});

		withEnv({ TERM_PROGRAM: "foot" }, () => {
			assert.deepStrictEqual(detectCapabilities(), { images: "sixel", trueColor: true, hyperlinks: true });
		});

		withEnv({ PI_IMAGE_PROTOCOL: "sixel" }, () => {
			assert.strictEqual(detectCapabilities().images, "sixel");
		});
	});

	it("falls back to text until a Sixel encoder is registered, caches results, and crops 6px bands cleanly", () => {
		setCapabilities({ images: "sixel", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 18 });

		const image = new Image(
			"AAAA",
			"image/png",
			{ fallbackColor: (value) => value },
			{ maxWidthCells: 4, filename: "shot.png" },
			{ widthPx: 40, heightPx: 54 },
		);
		assert.match(image.render(40)[0] ?? "", /^\[Image: shot\.png \[image\/png\] 40x54\]$/);

		let encodeCalls = 0;
		setSixelEncoder(({ widthPx, heightPx }) => {
			encodeCalls++;
			// 9 bands (54px = 3 rows * 18px) with active color #1 carried from band 2 into band 3
			return `\x1bP0;1q"1;1;${widthPx};${heightPx}#0;2;0;0;0#1;2;100;0;0#0AAA-BBB-#1CCC-DDD-EEE-FFF-#0GGG-HHH-III\x1b\\`;
		});
		image.invalidate();
		const lines = image.render(40);
		assert.strictEqual(encodeCalls, 1);
		assert.strictEqual(lines.length, 3);
		assert.deepStrictEqual(lines.slice(1), ["", ""]);
		assert.deepStrictEqual(getSixelImageMetadata(lines[0]!), {
			columns: 4,
			rows: 3,
			widthPx: 40,
			heightPx: 54,
		});
		assert.deepStrictEqual(getImageLineExtent(lines[0]!), {
			firstRow: 0,
			lastRow: 2,
			startCol: 0,
			endCol: 4,
		});

		// Re-rendering the same Image at the same width reuses its component line cache.
		assert.deepStrictEqual(image.render(40), lines);
		assert.strictEqual(encodeCalls, 1);

		// Crop middle row (hiddenRows=1, visibleRows=1 -> bands 3..5, preserving inherited active color #1).
		const cropped = cropSixelImageLine(lines[0]!, 1, 1);
		assert.strictEqual(cropped, '\x1bP0;1q"1;1;40;18#0;2;0;0;0#1;2;100;0;0#1DDD-EEE-FFF\x1b\\');
		assert.strictEqual(getSixelImageMetadata(cropped)?.rows, 1);

		// Raw Sixel lines report metadata directly from their DEC Sixel raster attributes.
		const raw = '\x1bP0;1q"1;1;30;36#0~~~\x1b\\';
		assert.deepStrictEqual(getSixelImageMetadata(raw), { columns: 3, rows: 2, widthPx: 30, heightPx: 36 });
		assert.deepStrictEqual(getImageLineExtent(`  ${raw}`), { firstRow: 0, lastRow: 1, startCol: 2, endCol: 5 });
	});

	it("fits cropped Sixel bands inside cells whose height is not a multiple of six", () => {
		setCellDimensions({ widthPx: 9, heightPx: 23 });
		const line = '\x1bP0;1q"1;1;9;69#0AAA-BBB-CCC-DDD-EEE-FFF-GGG-HHH-III-JJJ-KKK-LLL\x1b\\';
		const cropped = cropSixelImageLine(line, 1, 2);
		assert.strictEqual(cropped, '\x1bP0;1q"1;1;9;42#0DDD-EEE-FFF-GGG-HHH-III-JJJ\x1b\\');
		assert.strictEqual(getSixelImageMetadata(cropped)?.rows, 2);
	});

	it("swaps width and height in getJpegDimensions for EXIF orientations 5-8", () => {
		// Minimal JPEG: SOI + APP1(EXIF little-endian orientation=6) + SOF0(width=200, height=100) + EOI
		const exifPayload = Buffer.from([
			0x45,
			0x78,
			0x69,
			0x66,
			0x00,
			0x00, // "Exif\0\0"
			0x49,
			0x49,
			0x2a,
			0x00,
			0x08,
			0x00,
			0x00,
			0x00, // TIFF II, magic 42, IFD0 @ 8
			0x01,
			0x00, // 1 IFD entry
			0x12,
			0x01,
			0x03,
			0x00,
			0x01,
			0x00,
			0x00,
			0x00,
			0x06,
			0x00,
			0x00,
			0x00, // Orientation = 6
			0x00,
			0x00,
			0x00,
			0x00,
		]);
		const app1Len = Buffer.alloc(2);
		app1Len.writeUInt16BE(exifPayload.length + 2, 0);
		const sof0 = Buffer.from([
			0xff,
			0xc0,
			0x00,
			0x0b,
			0x08,
			0x00,
			0x64, // height = 100
			0x00,
			0xc8, // width = 200
			0x01,
			0x01,
			0x11,
			0x00,
		]);
		const jpeg = Buffer.concat([
			Buffer.from([0xff, 0xd8, 0xff, 0xe1]),
			app1Len,
			exifPayload,
			sof0,
			Buffer.from([0xff, 0xd9]),
		]);
		assert.deepStrictEqual(getJpegDimensions(jpeg.toString("base64")), { widthPx: 100, heightPx: 200 });
		assert.deepStrictEqual(
			readImageDimensions("image/jpeg", jpeg.length, (offset, length) => jpeg.subarray(offset, offset + length)),
			{ widthPx: 100, heightPx: 200 },
		);
	});

	it("applies EXIF orientation 5-8 to WebP VP8X dimensions", () => {
		const vp8xPayload = Buffer.alloc(10);
		vp8xPayload[0] = 0x08; // EXIF flag
		// width - 1 = 199 (200px), height - 1 = 99 (100px)
		vp8xPayload[4] = 199;
		vp8xPayload[7] = 99;
		const tiff = Buffer.from([
			0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, 0x01, 0x00, 0x12, 0x01, 0x03, 0x00, 0x01, 0x00, 0x00, 0x00,
			0x06, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
		]);
		const vp8xChunk = Buffer.concat([Buffer.from("VP8X"), Buffer.from([10, 0, 0, 0]), vp8xPayload]);
		const exifHeader = Buffer.alloc(8);
		exifHeader.write("EXIF", 0, "ascii");
		exifHeader.writeUInt32LE(tiff.length, 4);
		const body = Buffer.concat([Buffer.from("WEBP"), vp8xChunk, exifHeader, tiff]);
		const riffHeader = Buffer.alloc(8);
		riffHeader.write("RIFF", 0, "ascii");
		riffHeader.writeUInt32LE(body.length, 4);
		const webp = Buffer.concat([riffHeader, body]);
		assert.deepStrictEqual(getWebpDimensions(webp.toString("base64")), { widthPx: 100, heightPx: 200 });
		const skippedPixels = Buffer.alloc(256 * 1024);
		skippedPixels.write("VP8 ", 0, "ascii");
		skippedPixels.writeUInt32LE(skippedPixels.length - 8, 4);
		const withPixels = Buffer.concat([webp.subarray(0, 30), skippedPixels, webp.subarray(30)]);
		withPixels.writeUInt32LE(withPixels.length - 8, 4);
		let bytesRead = 0;
		assert.deepStrictEqual(
			readImageDimensions("image/webp", withPixels.length, (offset, length) => {
				bytesRead += length;
				return withPixels.subarray(offset, offset + length);
			}),
			getWebpDimensions(withPixels.toString("base64")),
		);
		assert.ok(bytesRead < 100, `expected only RIFF and EXIF headers, read ${bytesRead} bytes`);

		// Without the VP8X EXIF flag (bit 3 = 0x08), getWebpDimensions skips full-buffer EXIF scanning.
		const noExifVp8x = Buffer.from(webp);
		noExifVp8x[20] = 0x00;
		assert.deepStrictEqual(getWebpDimensions(noExifVp8x.toString("base64")), { widthPx: 200, heightPx: 100 });
	});

	it("treats Sixel DCS sequences as zero-width escape codes in width, slicing, stripping, and compositing", () => {
		const sixel = '\x1bP0;1q"1;1;40;54#0;2;100;0;0#0~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~\x1b\\';
		assert.strictEqual(visibleWidth(sixel), 0);
		assert.strictEqual(stripTerminalSequences(sixel), "");
		assert.strictEqual(sliceByColumn(sixel, 0, 20, true), sixel);
		assert.strictEqual(sliceByColumn(`abc${sixel}def`, 3, 3, true), `${sixel}def`);
		assert.strictEqual(sliceByColumn(`${sixel}abcdef`, 2, 3, true), "cde");
		const composited = compositeTuiLine(" ".repeat(40), sixel, 2, 20, 40);
		assert.ok(composited.includes(sixel), "compositeTuiLine must preserve the complete Sixel DCS sequence with ST");
	});

	it("preserves placement metadata when a Sixel encoder or raw Sixel line omits raster attributes", () => {
		setCapabilities({ images: "sixel", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		setSixelEncoder(() => "\x1bP0;1q#0;2;100;0;0#0!20~-!20~-!20~\x1b\\");
		try {
			const img = new Image(
				"AAAA",
				"image/png",
				{ fallbackColor: (v) => v },
				{ maxWidthCells: 2, maxHeightCells: 5 },
				{ widthPx: 20, heightPx: 30 },
			);
			const lines = img.render(20);
			assert.strictEqual(lines.length, 3);
			assert.deepStrictEqual(getSixelImageMetadata(lines[0]!), { columns: 2, rows: 3, widthPx: 20, heightPx: 30 });
			// Standalone raster-less Sixel line also resolves dimensions from band geometry.
			assert.deepStrictEqual(getSixelImageMetadata("\x1bP0;1q#0;2;100;0;0#0!20~-!20~-!20~\x1b\\"), {
				columns: 2,
				rows: 2,
				widthPx: 20,
				heightPx: 18,
			});
		} finally {
			setSixelEncoder(undefined);
			setCellDimensions({ widthPx: 9, heightPx: 18 });
			resetCapabilitiesCache();
		}
	});
});
