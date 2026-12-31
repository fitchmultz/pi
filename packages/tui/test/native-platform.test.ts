import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire, Module } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { getLinuxLibc, getNativeClipboard, getNativePlatformHelper } from "../src/native-platform.ts";
import {
	assertNoBannedCalls,
	C23_SYNTAX_MODES,
	C23_WARNING_FLAGS,
	CLIPBOARD_HEADER_PROBE,
	checkNoVlaOrAlloca,
	checkStandaloneHeaders,
	findBannedCallsInSource,
	runCompatC23RuntimeTests,
} from "./native-c23-checks.ts";

const compatHeader = fileURLToPath(new URL("../native/compat_c23.h", import.meta.url));
const napiHeader = fileURLToPath(new URL("../native/napi.h", import.meta.url));
const clipboardHeader = fileURLToPath(new URL("../native/clipboard.h", import.meta.url));
const darwinSource = fileURLToPath(new URL("../native/darwin/src/darwin-platform.m", import.meta.url));
const darwinFixture = fileURLToPath(new URL("./fixtures/clipboard-darwin-test.m", import.meta.url));

test("Darwin and shared C23 native sources contain no banned calls", () => {
	assert.deepEqual(findBannedCallsInSource('// strcpy(a,b);\n"gets(b)"; snprintf(a, 1, "");'), []);
	assert.deepEqual(findBannedCallsInSource("str\\\ncpy/**/(a,b); alloca(8); gets\n(buf);"), [
		"strcpy",
		"alloca",
		"gets",
	]);
	assertNoBannedCalls([compatHeader, napiHeader, clipboardHeader, darwinSource, darwinFixture]);
});

test(
	"Darwin verifies standalone C23 headers, VLA/alloca bans, and compat_c23 fallback",
	{ skip: process.platform !== "darwin" },
	(t) => {
		const dir = mkdtempSync(join(tmpdir(), "pi-c23-darwin-"));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		const compiler = { command: "xcrun", prefixArgs: ["clang"], cFlags: C23_WARNING_FLAGS };
		checkStandaloneHeaders(compiler, [
			{ path: compatHeader, flagSets: C23_SYNTAX_MODES },
			{ path: napiHeader, flagSets: [[], ["-O2", "-DNDEBUG"]] },
			{
				path: clipboardHeader,
				probe: CLIPBOARD_HEADER_PROBE,
				flagSets: [
					[],
					["-O2", "-DNDEBUG"],
					["-DPI_CLIPBOARD_WRITE"],
					["-DPI_CLIPBOARD_WRITE", "-DCOMPAT_C23_FORCE_FALLBACK"],
				],
			},
		]);
		checkNoVlaOrAlloca(compiler, [darwinSource, darwinFixture], ["-fobjc-arc", "-fobjc-arc-exceptions"]);
		const asanFlags = [
			"-DPI_TEST_ASAN",
			"-O1",
			"-fno-sanitize-recover=all",
			"-fno-omit-frame-pointer",
			"-fsanitize=address,undefined,float-divide-by-zero",
		];
		const asanEnv = {
			...process.env,
			ASAN_OPTIONS: "halt_on_error=1",
			UBSAN_OPTIONS: "halt_on_error=1:print_stacktrace=1",
		};
		runCompatC23RuntimeTests(compiler, dir, [
			{ flags: asanFlags, env: asanEnv },
			{ flags: [...asanFlags, "-DCOMPAT_C23_FORCE_FALLBACK"], env: asanEnv },
			{ flags: ["-O2", "-DNDEBUG"] },
			{ flags: ["-O2", "-DNDEBUG", "-DCOMPAT_C23_FORCE_FALLBACK"] },
		]);
	},
);

test("Darwin handles empty data and pasteboard exceptions", { skip: process.platform !== "darwin" }, (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-clipboard-darwin-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const executable = join(dir, "clipboard-test");
	const flags = ["clang", ...C23_WARNING_FLAGS, "-fobjc-arc", "-fobjc-arc-exceptions"];
	for (const source of [darwinFixture, darwinSource]) {
		execFileSync("xcrun", [
			...flags,
			"-O2",
			"-DNDEBUG",
			"--analyze",
			"-o",
			"/dev/null",
			"-Xanalyzer",
			"-analyzer-output=text",
			"-Xanalyzer",
			"-analyzer-werror",
			source,
		]);
	}
	const sanitizer = ["-O1", "-fno-sanitize-recover=all", "-fno-omit-frame-pointer"];
	const asanEnv = {
		...process.env,
		ASAN_OPTIONS: "halt_on_error=1",
		UBSAN_OPTIONS: "halt_on_error=1:print_stacktrace=1",
	};
	for (const profile of [
		[...sanitizer, "-fsanitize=address,undefined,float-divide-by-zero"],
		[...sanitizer, "-fsanitize=address,undefined,float-divide-by-zero", "-DCOMPAT_C23_FORCE_FALLBACK"],
		[...sanitizer, "-fsanitize=thread"],
		["-O2", "-DNDEBUG"],
		["-O2", "-DNDEBUG", "-DCOMPAT_C23_FORCE_FALLBACK"],
	]) {
		execFileSync("xcrun", [
			...flags,
			...profile,
			"-framework",
			"AppKit",
			"-framework",
			"CoreGraphics",
			"-framework",
			"Foundation",
			darwinFixture,
			"-o",
			executable,
		]);
		let env: NodeJS.ProcessEnv = process.env;
		if (profile.includes("-fsanitize=thread")) {
			env = { ...process.env, TSAN_OPTIONS: "halt_on_error=1" };
		} else if (profile.some((flag) => flag.startsWith("-fsanitize=address"))) {
			env = asanEnv;
		}
		execFileSync(executable, { env });
	}
});

// Decode ELF64 directly so validation also runs on macOS without GNU binutils.
function linuxDependencies(binary: Buffer): string[] {
	const sections = Number(binary.readBigUInt64LE(40));
	const size = binary.readUInt16LE(58);
	const count = binary.readUInt16LE(60);
	for (let index = 0; index < count; index++) {
		const section = sections + index * size;
		if (binary.readUInt32LE(section + 4) !== 6) continue; // SHT_DYNAMIC
		const dynamic = Number(binary.readBigUInt64LE(section + 24));
		const length = Number(binary.readBigUInt64LE(section + 32));
		const strings = sections + binary.readUInt32LE(section + 40) * size;
		const start = Number(binary.readBigUInt64LE(strings + 24));
		const needed: string[] = [];
		for (let offset = dynamic; offset < dynamic + length; offset += 16) {
			if (binary.readBigUInt64LE(offset) !== 1n) continue; // DT_NEEDED
			const name = start + Number(binary.readBigUInt64LE(offset + 8));
			needed.push(binary.toString("ascii", name, binary.indexOf(0, name)));
		}
		return needed;
	}
	assert.fail("Missing ELF dynamic section");
}

for (const arch of ["x64", "arm64"]) {
	for (const libc of ["gnu", "musl"]) {
		test(`Linux ${arch}-${libc} prebuild matches its ABI and page size`, () => {
			const binary = readFileSync(
				new URL(`../native/linux/prebuilds/linux-${arch}-${libc}/linux-platform-x11.node`, import.meta.url),
			);
			assert.equal(binary.subarray(0, 6).toString(), "\x7fELF\x02\x01");
			assert.equal(binary.readUInt16LE(18), arch === "arm64" ? 183 : 62);
			const pageSize = arch === "arm64" ? 65536n : 4096n;
			const offset = Number(binary.readBigUInt64LE(32));
			const entrySize = binary.readUInt16LE(54);
			const count = binary.readUInt16LE(56);
			let loadSegments = 0;
			let stackSegments = 0;
			let relro = false;
			for (let index = 0; index < count; index++) {
				const entry = offset + index * entrySize;
				const type = binary.readUInt32LE(entry);
				assert.notEqual(type, 3, "Addon must not have a PT_INTERP segment");
				if (type === 0x6474e551) {
					stackSegments++;
					assert.equal(binary.readUInt32LE(entry + 4), 6, "PT_GNU_STACK must be read/write only");
				}
				if (type === 0x6474e552) relro = true; // PT_GNU_RELRO
				if (type !== 1) continue;
				loadSegments++;
				const fileOffset = binary.readBigUInt64LE(entry + 8);
				const address = binary.readBigUInt64LE(entry + 16);
				assert.equal((address - fileOffset) % pageSize, 0n);
				assert.ok(binary.readBigUInt64LE(entry + 48) >= pageSize);
			}
			assert.ok(loadSegments > 0);
			assert.equal(stackSegments, 1, "Addon must declare one PT_GNU_STACK segment");
			assert.ok(relro, "Addon must have a PT_GNU_RELRO segment");
			const needed = linuxDependencies(binary);
			for (const lib of ["libxcb.so.1", "libXau.so.6", "libXdmcp.so.6"]) assert.ok(needed.includes(lib));
			const musl = arch === "arm64" ? "libc.musl-aarch64.so.1" : "libc.musl-x86_64.so.1";
			assert.deepEqual(
				needed.filter((name) => name.startsWith("libc.")),
				[libc === "gnu" ? "libc.so.6" : musl],
			);
			const versions = binary.toString("latin1").match(/GLIBC_[^\0]+/g) ?? [];
			if (libc === "musl") assert.deepEqual(versions, []);
			else {
				assert.ok(versions.length > 0);
				for (const version of versions) {
					assert.match(version, /^GLIBC_2\.(?:[0-9]|1[0-9]|2[0-7])(?:\.[0-9]+)?$|^GLIBC_2\.28$/);
				}
			}
		});
	}
}

// Opt in on a Windows test desktop: this replaces the system clipboard contents.
test(
	"writes Windows clipboard text through the native helper without command fallbacks",
	{ skip: process.platform !== "win32" || process.env.PI_TEST_NATIVE_CLIPBOARD !== "1" },
	async () => {
		const clipboard = getNativeClipboard();
		assert.ok(clipboard?.setText);
		for (const text of ["clipboard café 日本語", "", "second write"]) {
			await clipboard.setText(text);
			assert.equal(await clipboard.getText(), text);
			assert.equal(await clipboard.getImage(), null);
		}
	},
);

test(
	"uses the native platform helper directly as the clipboard API",
	{ skip: !["darwin", "win32"].includes(process.platform) || !["arm64", "x64"].includes(process.arch) },
	() => {
		const clipboard = getNativeClipboard();
		assert.ok(clipboard);
		assert.equal(typeof clipboard.getText, "function");
		assert.equal(typeof clipboard.getImage, "function");
		assert.equal(typeof clipboard.setText, "function");
		assert.equal(clipboard, getNativePlatformHelper());
		assert.equal(clipboard, getNativeClipboard());
	},
);

test("Linux loads X11 lazily and rechecks DISPLAY", { skip: !["arm64", "x64"].includes(process.arch) }, async (t) => {
	const require = createRequire(import.meta.url);
	const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
	const display = process.env.DISPLAY;
	const waylandDisplay = process.env.WAYLAND_DISPLAY;
	const termux = process.env.TERMUX_VERSION;
	const modulePath = fileURLToPath(
		new URL(
			`../native/linux/prebuilds/linux-${process.arch}-${getLinuxLibc()}/linux-platform-x11.node`,
			import.meta.url,
		),
	);
	const previous = require.cache[modulePath];
	t.after(() => {
		Object.defineProperty(process, "platform", platform);
		if (display === undefined) delete process.env.DISPLAY;
		else process.env.DISPLAY = display;
		if (waylandDisplay === undefined) delete process.env.WAYLAND_DISPLAY;
		else process.env.WAYLAND_DISPLAY = waylandDisplay;
		if (termux === undefined) delete process.env.TERMUX_VERSION;
		else process.env.TERMUX_VERSION = termux;
		if (previous) require.cache[modulePath] = previous;
		else delete require.cache[modulePath];
	});
	Object.defineProperty(process, "platform", { value: "linux" });
	delete process.env.DISPLAY;
	process.env.WAYLAND_DISPLAY = "wayland-0";
	assert.equal(getNativeClipboard(), undefined); // Wayland paste uses wl-paste.
	let available = false;
	const helper = {
		getText: t.mock.fn(async () => (available ? "X11" : undefined)),
		getImage: t.mock.fn(async () => null),
	};
	const module = new Module(modulePath);
	module.exports = helper;
	require.cache[modulePath] = module;
	process.env.DISPLAY = ":99";
	process.env.TERMUX_VERSION = "test";
	assert.equal(getNativeClipboard(), undefined);
	delete process.env.TERMUX_VERSION;
	const clipboard = getNativeClipboard()!;
	assert.equal(clipboard, helper);
	assert.equal(helper.getText.mock.callCount(), 0);
	assert.equal(await clipboard.getText(), undefined);
	available = true;
	assert.equal(await clipboard.getText(), "X11");
	assert.equal(await clipboard.getImage(), null);
	delete process.env.DISPLAY;
	assert.equal(getNativeClipboard(), undefined);
	process.env.DISPLAY = ":1";
	assert.equal(getNativeClipboard(), clipboard);
});
