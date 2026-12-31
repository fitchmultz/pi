import assert from "node:assert";
import cp, { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { syncBuiltinESMExports } from "node:module";
import { describe, it } from "node:test";
import { Image } from "../src/components/image.ts";
import {
	detectCapabilities,
	getCapabilities,
	getCellDimensions,
	isSixelImageLine,
	onCapabilitiesChange,
	parseTmuxProbeOutput,
	probeTmuxCapabilitiesAsync,
	refreshCapabilities,
	resetCapabilitiesCache,
	setCapabilities,
	setCapabilityOverrides,
	setCellDimensions,
	setSixelEncoder,
	type TerminalCapabilities,
} from "../src/terminal-image.ts";
import { TuiAltScreen } from "../src/tui-alt-screen.ts";
import { TuiMainScreen } from "../src/tui-main-screen.ts";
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
			if (v === undefined) {
				delete process.env[k];
			} else {
				process.env[k] = v;
			}
		}
		return fn();
	} finally {
		for (const key of ENV_KEYS) {
			const previous = saved[key];
			if (previous === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = previous;
			}
		}
	}
}

function hasTmux34(): boolean {
	const versionOutput = spawnSync("tmux", ["-V"], { encoding: "utf8" }).stdout;
	const match = typeof versionOutput === "string" ? /tmux (\d+)\.(\d+)/.exec(versionOutput) : null;
	if (!match) {
		return false;
	}
	const major = Number(match[1]);
	const minor = Number(match[2]);
	return major > 3 || (major === 3 && minor >= 4);
}

await describe("detectCapabilities", async () => {
	await it("PIF-455: fullscreen reuses startup detection and main-screen resize probes asynchronously", (t) => {
		const spawned = channel("child_process");
		let asyncCalls = 0;
		const count = (): void => {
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

	await it("applies environment overrides, auto values, programmatic overrides, and tmux probe bypass", () => {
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
		assert.deepStrictEqual(
			withEnv(
				{ TERM_PROGRAM: "ghostty", PI_HYPERLINKS: "auto", PI_IMAGE_PROTOCOL: "auto", PI_TRUE_COLOR: "auto" },
				() => detectCapabilities(),
			),
			{ images: "kitty", trueColor: true, hyperlinks: true },
		);
		assert.strictEqual(withEnv({ PI_IMAGE_PROTOCOL: "sixel" }, () => detectCapabilities()).images, "sixel");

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

	await it("detects capabilities across terminals, multiplexers, and direct-color TERM values", () => {
		const cases: ReadonlyArray<{
			name: string;
			env: Record<string, string | undefined>;
			probe?: () => boolean;
			expected: Partial<TerminalCapabilities>;
		}> = [
			{ name: "unknown terminal", env: {}, expected: { images: null, hyperlinks: false } },
			{
				name: "tmux forwarding hyperlinks",
				env: { TMUX: "/tmp/tmux-1000/default,1234,0", TERM_PROGRAM: "ghostty" },
				probe: () => true,
				expected: { images: null, hyperlinks: true },
			},
			{
				name: "tmux not forwarding hyperlinks",
				env: { TMUX: "/tmp/tmux-1000/default,1234,0", TERM_PROGRAM: "ghostty" },
				probe: () => false,
				expected: { images: null, hyperlinks: false },
			},
			{
				name: "TERM=tmux-* forwards hyperlinks",
				env: { TERM: "tmux-256color", TERM_PROGRAM: "iterm.app" },
				probe: () => true,
				expected: { images: null, hyperlinks: true },
			},
			{
				name: "TERM=tmux-* disables hyperlinks when unsupported",
				env: { TERM: "tmux-256color", TERM_PROGRAM: "iterm.app" },
				probe: () => false,
				expected: { images: null, hyperlinks: false },
			},
			{
				name: "screen disables hyperlinks",
				env: { TERM: "screen-256color" },
				expected: { images: null, hyperlinks: false },
			},
			// #10618
			{
				name: "screen ignores inherited COLORTERM",
				env: { TERM: "screen.xterm-256color", COLORTERM: "truecolor" },
				expected: { trueColor: false },
			},
			{ name: "screen-direct enables trueColor", env: { TERM: "screen-direct" }, expected: { trueColor: true } },
			// #10573
			{
				name: "Herdr enables hyperlinks and Kitty images",
				env: { TERM_PROGRAM: "herdr", TERM: "xterm-256color", COLORTERM: "truecolor", KITTY_WINDOW_ID: "1" },
				expected: { images: "kitty", trueColor: true, hyperlinks: true },
			},
			{
				name: "Herdr respects PI_HYPERLINKS=0",
				env: { TERM_PROGRAM: "herdr", PI_HYPERLINKS: "0" },
				expected: { hyperlinks: false },
			},
			// #11131
			{
				name: "Rex enables hyperlinks and Kitty when KITTY_WINDOW_ID set",
				env: { TERM_PROGRAM: "rex", TERM: "xterm-256color", KITTY_WINDOW_ID: "1" },
				expected: { images: "kitty", trueColor: true, hyperlinks: true },
			},
			{
				name: "Rex respects PI_HYPERLINKS=0",
				env: { TERM_PROGRAM: "rex", PI_HYPERLINKS: "0" },
				expected: { hyperlinks: false },
			},
			{ name: "Orca without image signal", env: { TERM_PROGRAM: "Orca" }, expected: { images: null } },
			{
				name: "Orca advertising Kitty",
				env: { TERM_PROGRAM: "Orca", ORCA_IMAGE_PROTOCOL: "kitty" },
				expected: { images: "kitty", trueColor: true, hyperlinks: true },
			},
			{ name: "Ghostty", env: { TERM_PROGRAM: "ghostty" }, expected: { images: "kitty", hyperlinks: true } },
			{
				name: "Ghostty under cmux keeps Kitty images",
				env: { TERM_PROGRAM: "ghostty", CMUX_WORKSPACE_ID: "workspace" },
				expected: { images: "kitty", hyperlinks: true },
			},
			{ name: "Kitty", env: { KITTY_WINDOW_ID: "1" }, expected: { images: "kitty", hyperlinks: true } },
			{ name: "WezTerm", env: { WEZTERM_PANE: "0" }, expected: { hyperlinks: true } },
			{
				name: "Warp via TERM_PROGRAM",
				env: { TERM_PROGRAM: "WarpTerminal" },
				expected: { images: "kitty", trueColor: true, hyperlinks: true },
			},
			{
				name: "Warp via WARP_SESSION_ID",
				env: { WARP_SESSION_ID: "some-session-id" },
				expected: { images: "kitty", trueColor: true, hyperlinks: true },
			},
			{
				name: "Warp via WARP_TERMINAL_SESSION_UUID",
				env: { WARP_TERMINAL_SESSION_UUID: "d0e1a2e5-7ca7-44cd-9037-ac7222011161" },
				expected: { images: "kitty", trueColor: true, hyperlinks: true },
			},
			{
				name: "Warp inside tmux disables images",
				env: { TERM_PROGRAM: "WarpTerminal", TMUX: "/tmp/tmux-1000/default,1234,0", TERM: "tmux-256color" },
				probe: () => true,
				expected: { images: null, hyperlinks: true },
			},
			{ name: "iTerm2", env: { TERM_PROGRAM: "iterm.app" }, expected: { hyperlinks: true } },
			{ name: "VSCode", env: { TERM_PROGRAM: "vscode" }, expected: { hyperlinks: true } },
			{
				name: "Foot native Sixel",
				env: { TERM_PROGRAM: "foot" },
				expected: { images: "sixel", trueColor: true, hyperlinks: true },
			},
			{
				name: "Alacritty via TERM",
				env: { TERM: "alacritty", COLORTERM: "truecolor" },
				expected: { images: null, trueColor: true, hyperlinks: true },
			},
			{
				name: "Alacritty via ALACRITTY_WINDOW_ID",
				env: { TERM: "xterm-256color", COLORTERM: "truecolor", ALACRITTY_WINDOW_ID: "1" },
				expected: { images: null, trueColor: true, hyperlinks: true },
			},
			{ name: "Zed", env: { TERM_PROGRAM: "zed" }, expected: { images: null, trueColor: true, hyperlinks: true } },
			{
				name: "Windows Terminal outside multiplexers",
				env: { WT_SESSION: "session", TERM: "xterm-256color" },
				expected: { images: null, trueColor: true, hyperlinks: true },
			},
			{
				name: "JetBrains terminal",
				env: { TERMINAL_EMULATOR: "JetBrains-JediTerm", TERM: "xterm-256color" },
				expected: { images: null, trueColor: true, hyperlinks: false },
			},
			{
				name: "Windows Terminal does not inherit truecolor through tmux",
				env: { WT_SESSION: "session", TMUX: "/tmp/tmux-1000/default,1234,0", TERM: "tmux-256color" },
				probe: () => false,
				expected: { images: null, trueColor: false, hyperlinks: false },
			},
			{
				name: "explicit COLORTERM works through tmux",
				env: { COLORTERM: "truecolor", TMUX: "/tmp/tmux-1000/default,1234,0", TERM: "tmux-256color" },
				probe: () => false,
				expected: { images: null, trueColor: true, hyperlinks: false },
			},
			{
				name: "xterm-direct enables truecolor",
				env: { TERM: "xterm-direct" },
				probe: () => false,
				expected: { trueColor: true },
			},
		];

		for (const testCase of cases) {
			const actual = withEnv(testCase.env, () => detectCapabilities(testCase.probe));
			const actualByKey = new Map<string, unknown>(Object.entries(actual));
			for (const [key, expectedValue] of Object.entries(testCase.expected)) {
				assert.strictEqual(actualByKey.get(key), expectedValue, `${testCase.name}: ${key}`);
			}
		}
	});

	await it("reads off, on, and all from the pane's actual tmux passthrough option", (t) => {
		if (!hasTmux34()) {
			t.skip("tmux 3.4+ required for allow-passthrough=all");
			return;
		}
		const server = ["-L", `pi-tui-${randomUUID()}`, "-f", "/dev/null"];
		const socket = execFileSync("tmux", [...server, "new-session", "-d", "-P", "-F", "#{socket_path},#{pid},0"], {
			encoding: "utf8",
		}).trim();
		try {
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

	await it("selects Kitty placeholders only when tmux passes graphics through to a capable client", () => {
		const detect = (env: Record<string, string | undefined>, passthrough = true, sixel = true) =>
			withEnv({ TERM: "tmux-256color", ...env }, () =>
				detectCapabilities(() => ({ hyperlinks: true, sixel, passthrough })),
			);
		const placeholderEnvs: ReadonlyArray<Record<string, string>> = [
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
		];
		for (const env of placeholderEnvs) {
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
		for (const fallbackEnv of [
			{ TERM_PROGRAM: "foot" },
			{ LC_TERMINAL: "iTerm2", LC_TERMINAL_VERSION: "3.5.5" },
			{ LC_TERMINAL: "iTerm2", LC_TERMINAL_VERSION: "3.6.6" },
			{ TERM_PROGRAM: "iterm.app", TERM_PROGRAM_VERSION: "3.5.6" },
			{ ITERM_SESSION_ID: "session", TERM_PROGRAM: "tmux", TERM_PROGRAM_VERSION: "3.4" },
		]) {
			assert.equal(detect(fallbackEnv).images, "sixel");
		}
		for (const protocol of ["kitty", "iterm2", "sixel", "none", "0"]) {
			const caps = detect({ KITTY_WINDOW_ID: "1", PI_IMAGE_PROTOCOL: protocol, PI_HYPERLINKS: "1" });
			assert.equal(caps.images, protocol === "none" || protocol === "0" ? null : protocol);
			assert.equal(caps.kittyPlaceholders, protocol === "kitty" ? true : undefined);
		}
	});

	await it("detects Sixel and cell dimensions from tmux probe results", (t) => {
		const previousCell = getCellDimensions();
		t.after(() => {
			setCellDimensions(previousCell);
			resetCapabilitiesCache();
		});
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
	});

	await it("detects Ghostty, Kitty, PocketMux, and iTerm2 3.6.7+ placeholders from pane-scoped tmux clients", () => {
		const baseEnv = { TMUX: "/tmp/tmux-501/default,1234,26", TMUX_PANE: "%42", TERM: "tmux-256color" };
		const probe = (lines: readonly string[]): TerminalCapabilities =>
			withEnv(baseEnv, () => detectCapabilities(() => parseTmuxProbeOutput(lines.join("\n"))));

		assert.deepStrictEqual(
			probe([
				"PANE\t$26\t1\t16x36\tall",
				"CLIENT\t$26\txterm-ghostty\tghostty 1.4.0\t256,bpaste,clipboard,hyperlinks,extkeys,focus,RGB,sync,title\tattached,focused,UTF-8",
			]),
			{
				images: "kitty",
				kittyPlaceholders: true,
				tmuxPassthrough: true,
				tmuxPassthroughAll: true,
				trueColor: false,
				hyperlinks: true,
			},
		);

		assert.deepStrictEqual(
			probe([
				"PANE\t$26\t1\t10x20\ton",
				"CLIENT\t$26\txterm-kitty\tkitty(0.40.1)\t256,hyperlinks,RGB\tattached,focused,UTF-8",
			]),
			{ images: "kitty", kittyPlaceholders: true, tmuxPassthrough: true, trueColor: false, hyperlinks: true },
		);

		const clientImageCases: ReadonlyArray<[string, readonly string[], TerminalCapabilities["images"]]> = [
			[
				"iTerm2 3.7.9 -> kitty",
				[
					"PANE\t$26\t1\t10x20\tall",
					"CLIENT\t$26\txterm-256color\tiTerm2 3.7.9\t256,hyperlinks,sixel,RGB\tattached,focused,UTF-8",
				],
				"kitty",
			],
			[
				"iTerm2 3.6.6 -> sixel",
				[
					"PANE\t$26\t1\t10x20\tall",
					"CLIENT\t$26\txterm-256color\tiTerm2 3.6.6\t256,hyperlinks,sixel,RGB\tattached,focused,UTF-8",
				],
				"sixel",
			],
			[
				"Ghostty with allow-passthrough off -> null",
				[
					"PANE\t$26\t1\t16x36\toff",
					"CLIENT\t$26\txterm-ghostty\tghostty 1.4.0\t256,hyperlinks,RGB\tattached,focused,UTF-8",
				],
				null,
			],
			[
				"WezTerm without sixel -> null",
				[
					"PANE\t$26\t1\t10x20\tall",
					"CLIENT\t$26\twezterm\tWezTerm 20240203\t256,hyperlinks,RGB\tattached,focused,UTF-8",
				],
				null,
			],
			[
				"WezTerm with sixel -> sixel",
				[
					"PANE\t$26\t1\t10x20\tall",
					"CLIENT\t$26\twezterm\tWezTerm 20240203\t256,hyperlinks,sixel,RGB\tattached,focused,UTF-8",
				],
				"sixel",
			],
		];
		for (const [label, lines, expected] of clientImageCases) {
			assert.equal(probe(lines).images, expected, label);
		}
	});

	await it("excludes foreign-session clients, control-mode watchers, mixed non-sixel clients, and stale outer env vars", () => {
		const baseEnv = { TMUX: "/tmp/tmux-501/default,1234,2", TMUX_PANE: "%2", TERM: "tmux-256color" };

		const detachedCaps = withEnv(baseEnv, () =>
			detectCapabilities(() =>
				parseTmuxProbeOutput(
					[
						"PANE\t$2\t1\t16x32\tall",
						"CLIENT\t$26\txterm-256color\tiTerm2 3.5.5\t256,hyperlinks,sixel,RGB\tattached,focused,UTF-8",
					].join("\n"),
				),
			),
		);
		assert.strictEqual(detachedCaps.images, null);
		assert.strictEqual(detachedCaps.hyperlinks, false);

		const ghosttyWatchedCaps = withEnv(baseEnv, () =>
			detectCapabilities(() =>
				parseTmuxProbeOutput(
					[
						"PANE\t$2\t1\t16x36\tall",
						"CLIENT\t$2\txterm-ghostty\tghostty 1.4.0\t256,hyperlinks,RGB\tattached,focused,UTF-8",
						"CLIENT\t$2\t\t\t\tattached,control-mode,ignore-size,no-output,UTF-8",
					].join("\n"),
				),
			),
		);
		assert.strictEqual(ghosttyWatchedCaps.images, "kitty");
		assert.strictEqual(ghosttyWatchedCaps.kittyPlaceholders, true);

		const mixedCaps = withEnv(baseEnv, () =>
			detectCapabilities(() =>
				parseTmuxProbeOutput(
					[
						"PANE\t$2\t1\t16x36\tall",
						"CLIENT\t$2\txterm-ghostty\tghostty 1.4.0\t256,hyperlinks,RGB\tattached,focused,UTF-8",
						"CLIENT\t$2\txterm-256color\tiTerm2 3.5.5\t256,hyperlinks,sixel,RGB\tattached,UTF-8",
					].join("\n"),
				),
			),
		);
		assert.strictEqual(mixedCaps.images, null);

		const staleEnvCaps = withEnv({ ...baseEnv, GHOSTTY_RESOURCES_DIR: "/ghostty", TERM_PROGRAM: "ghostty" }, () =>
			detectCapabilities(() =>
				parseTmuxProbeOutput(
					[
						"PANE\t$2\t1\t10x20\tall",
						"CLIENT\t$2\txterm-256color\tApple_Terminal\t256,title\tattached,focused,UTF-8",
					].join("\n"),
				),
			),
		);
		assert.strictEqual(staleEnvCaps.images, null);
	});

	await it("never emits Sixel for a detached real tmux pane with empty outer env", async (t) => {
		if (!hasTmux34()) {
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

	await it("parses optional windowActiveClients and paneActive fields in parseTmuxProbeOutput", () => {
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

	await it("refreshes tmux capabilities dynamically with resize throttling and change listeners", (t) => {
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
		const unsubscribe = onCapabilitiesChange((caps) => {
			observed.push(caps.images);
		});
		const previousCell = getCellDimensions();
		resetCapabilitiesCache();
		t.after(() => {
			unsubscribe();
			setCellDimensions(previousCell);
			resetCapabilitiesCache();
		});

		withEnv({ TMUX: "/tmp/tmux-501/default,1234,2", TMUX_PANE: "%2", TERM: "tmux-256color" }, () => {
			const seeded = refreshCapabilities({ force: true, tmuxProbe: probe });
			assert.strictEqual(seeded.capabilities.images, "sixel");
			assert.strictEqual(seeded.changed, false);
			assert.strictEqual(probeCalls, 1);

			current = ghostty;
			const switched = refreshCapabilities({ force: false, minIntervalMs: 5000, tmuxProbe: probe });
			assert.strictEqual(switched.changed, true);
			assert.strictEqual(switched.cellDimensionsChanged, true);
			assert.strictEqual(switched.capabilities.images, "kitty");
			assert.strictEqual(switched.capabilities.kittyPlaceholders, true);
			assert.strictEqual(probeCalls, 2);
			assert.deepStrictEqual(observed, ["kitty"]);

			current = iTermSixel;
			const throttled = refreshCapabilities({ force: false, minIntervalMs: 5000, tmuxProbe: probe });
			assert.strictEqual(throttled.changed, false);
			assert.strictEqual(probeCalls, 2);

			const forced = refreshCapabilities({ force: true, minIntervalMs: 5000, tmuxProbe: probe });
			assert.strictEqual(forced.changed, true);
			assert.strictEqual(forced.capabilities.images, "sixel");
			assert.strictEqual(probeCalls, 3);
			assert.deepStrictEqual(observed, ["kitty", "sixel"]);
		});
	});

	await it("invalidates Image cached lines and encoded payload when image protocol changes at the same width", (t) => {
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
			{ fallbackColor: (value) => value },
			{ imageId: 77, filename: "plan.png" },
			{ widthPx: 9, heightPx: 18 },
		);

		setCapabilities({ images: "sixel", trueColor: true, hyperlinks: true });
		const sixelLines = image.render(40);
		assert.ok(
			sixelLines.some((line) => isSixelImageLine(line)),
			"renders Sixel DCS initially",
		);

		setCapabilities({
			images: "kitty",
			kittyPlaceholders: true,
			tmuxPassthrough: true,
			trueColor: true,
			hyperlinks: true,
		});
		const kittyLines = image.render(40);
		assert.ok(
			!kittyLines.some((line) => isSixelImageLine(line)),
			"must not return cached Sixel DCS after switching to Kitty",
		);
		assert.ok(
			kittyLines.some((line) => line.includes("\u{10eeee}")),
			"must re-render Kitty Unicode placeholders",
		);

		setCapabilities({ images: null, trueColor: true, hyperlinks: false });
		const fallbackLines = image.render(40);
		assert.ok(!fallbackLines.some((line) => isSixelImageLine(line)), "must not emit Sixel DCS on text-only terminal");
		assert.ok(!fallbackLines.some((line) => line.includes("\u{10eeee}")), "must not emit Kitty placeholders");
		assert.ok((fallbackLines[0] ?? "").includes("plan.png"), "must render text fallback");
	});
});
