import assert from "node:assert/strict";
import { type ChildProcessWithoutNullStreams, execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes, randomInt } from "node:crypto";
import { once } from "node:events";
import { lstatSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { after, before, describe, it, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { getLinuxLibc } from "../src/native-platform.ts";
import {
	assertNoBannedCalls,
	C23_STACK_BAN_FLAGS,
	C23_SYNTAX_MODES,
	C23_WARNING_FLAGS,
	CLIPBOARD_HEADER_PROBE,
	CLIPBOARD_WORKER_HEADER_PROBE,
	checkNoVlaOrAlloca,
	checkStandaloneHeaders,
	runCompatC23RuntimeTests,
} from "./native-c23-checks.ts";

const exec = promisify(execFile);
const fixtures = fileURLToPath(new URL("./fixtures/", import.meta.url));
const nativeRoot = fileURLToPath(new URL("../native/", import.meta.url));
const native = fileURLToPath(new URL("../native/linux/", import.meta.url));
const supported = process.platform === "linux" && ["arm64", "x64"].includes(process.arch);
const dependenciesAvailable =
	supported &&
	spawnSync("sh", ["-c", "command -v cc && command -v Xvfb && command -v xclip && pkg-config --exists xcb"], {
		stdio: "ignore",
	}).status === 0;

if (supported && process.env.CI === "true") {
	assert.ok(dependenciesAvailable, "Linux clipboard CI requires cc, Xvfb, xclip, pkg-config and libxcb headers");
}

interface ReaderResult {
	ok: boolean;
	value?: string | null;
	unavailable?: boolean;
	length?: number;
	hash?: string;
	error?: string;
}

async function startServer(
	t: TestContext,
	command: string,
	args: string[],
	env: NodeJS.ProcessEnv,
): Promise<{ child: ChildProcessWithoutNullStreams }> {
	const child = spawn(command, args, { env, stdio: "pipe" });
	t.after(async () => {
		if (child.exitCode === null && child.signalCode === null) {
			const exited = once(child, "exit");
			child.kill("SIGTERM"); // Let Xvfb unlink its socket and lock.
			await exited;
		}
	});
	let stderr = "";
	child.stderr.on("data", (data: Buffer) => {
		stderr += data.toString();
	});
	await new Promise<void>((resolve, reject) => {
		child.once("error", reject);
		child.once("exit", (code) => reject(new Error(`${command} exited with ${code}: ${stderr}`)));
		if (command === "Xvfb") child.once("spawn", resolve);
		else child.stdout.once("data", () => resolve());
	});
	return { child };
}

async function startIsolatedX11(t: TestContext, baseEnv: NodeJS.ProcessEnv, authority?: string) {
	const env = authority ? { ...baseEnv, XAUTHORITY: authority } : baseEnv;
	// Xwayland can own a live socket without a lock file. Xvfb's automatic
	// display selection may then unlink it. Check both names, including dangling links.
	let display: number;
	do {
		display = randomInt(99, 65536 - 6000);
	} while (
		lstatSync(`/tmp/.X${display}-lock`, { throwIfNoEntry: false }) ||
		lstatSync(`/tmp/.X11-unix/X${display}`, { throwIfNoEntry: false })
	);
	const { child } = await startServer(
		t,
		"Xvfb",
		[`:${display}`, "-screen", "0", "640x480x24", "-nolisten", "tcp", ...(authority ? ["-auth", authority] : [])],
		env,
	);
	const deadline = performance.now() + 5000;
	while (!lstatSync(`/tmp/.X11-unix/X${display}`, { throwIfNoEntry: false })?.isSocket()) {
		assert.equal(child.exitCode, null, `Xvfb exited before opening display :${display}`);
		assert.ok(performance.now() < deadline, `Xvfb did not open display :${display}`);
		await delay(10);
	}
	assert.equal(readFileSync(`/tmp/.X${display}-lock`, "utf8").trim(), String(child.pid));
	return { child, env: { ...env, DISPLAY: `:${display}` } };
}

function authorityEntry(method: string, display = "", data = randomBytes(16)) {
	const protocol = Buffer.from(method);
	const number = Buffer.from(display);
	// FamilyWild with empty address matches the isolated display chosen at startup.
	return Buffer.concat([
		Buffer.from([255, 255, 0, 0, 0, number.length]),
		number,
		Buffer.from([0, protocol.length]),
		protocol,
		Buffer.from([0, data.length]),
		data,
	]);
}

const flags = [...C23_WARNING_FLAGS, "-D_GNU_SOURCE", "-pthread"];
const compatHeader = join(nativeRoot, "compat_c23.h");
const napiHeader = join(nativeRoot, "napi.h");
const clipboardHeader = join(nativeRoot, "clipboard.h");
const workerHeader = join(native, "src/clipboard-worker.h");
const x11 = join(fixtures, "clipboard-x11-test.c");
const worker = join(fixtures, "clipboard-worker-test.c");
const sanitizer = join(fixtures, "clipboard-sanitizer-test.c");
const libs = ["-lxcb", "-lXau", "-lXdmcp", "-lpthread", "-ldl"];
const optimized = ["-O2", "-DNDEBUG"];
const hasClang = supported && spawnSync("clang", ["--version"], { stdio: "ignore" }).status === 0;
const addressSanitizers = hasClang
	? "address,undefined,float-divide-by-zero,function"
	: "address,undefined,float-divide-by-zero";

const platformSource = join(native, "src/linux-platform-x11.c");

it("contains no banned calls in Linux and shared C23 native sources", () => {
	assertNoBannedCalls([
		compatHeader,
		napiHeader,
		clipboardHeader,
		workerHeader,
		platformSource,
		x11,
		worker,
		sanitizer,
	]);
});

it("verifies standalone C23 headers and VLA/alloca bans", { skip: !dependenciesAvailable }, () => {
	const compiler = { command: hasClang ? "clang" : "cc", prefixArgs: [], cFlags: flags };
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
		{ path: workerHeader, probe: CLIPBOARD_WORKER_HEADER_PROBE, flagSets: C23_SYNTAX_MODES },
	]);
	checkNoVlaOrAlloca(compiler, [platformSource, x11, worker, sanitizer]);
});

it(
	"verifies compat_c23 and Linux X11 clipboard under COMPAT_C23_FORCE_FALLBACK",
	{ skip: !dependenciesAvailable, timeout: 30000 },
	async (t) => {
		const dir = mkdtempSync(join(tmpdir(), "pi-clipboard-fallback-"));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		const compilerCommand = hasClang ? "clang" : "cc";
		const compiler = { command: compilerCommand, prefixArgs: [], cFlags: flags };
		const asanFlags = [
			"-DPI_TEST_ASAN",
			"-O1",
			`-fsanitize=${addressSanitizers}`,
			"-fno-sanitize-recover=all",
			"-fno-omit-frame-pointer",
		];
		const asanEnv: NodeJS.ProcessEnv = {
			...process.env,
			ASAN_OPTIONS: "detect_leaks=1:halt_on_error=1",
			UBSAN_OPTIONS: "halt_on_error=1:print_stacktrace=1",
		};
		runCompatC23RuntimeTests(compiler, dir, [
			{ flags: asanFlags, env: asanEnv },
			{ flags: [...asanFlags, "-DCOMPAT_C23_FORCE_FALLBACK"], env: asanEnv },
			{ flags: optimized },
			{ flags: [...optimized, "-DCOMPAT_C23_FORCE_FALLBACK"] },
		]);

		const fallbackBuild = [...flags, ...C23_STACK_BAN_FLAGS, ...asanFlags, "-DCOMPAT_C23_FORCE_FALLBACK"];
		const x11Binary = join(dir, "x11-fallback-test");
		const sanitizerBinary = join(dir, "sanitizer-fallback-test");
		execFileSync(compilerCommand, [...fallbackBuild, x11, ...libs, "-o", x11Binary]);
		execFileSync(compilerCommand, [...fallbackBuild, "-rdynamic", sanitizer, ...libs, "-o", sanitizerBinary]);
		assert.equal(execFileSync(x11Binary, ["metadata"], { encoding: "utf8", env: asanEnv }).trim(), "validated");
		assert.equal(execFileSync(x11Binary, ["unix-display"], { encoding: "utf8", env: asanEnv }).trim(), "validated");

		const authority = join(dir, "fallback.auth");
		const data = randomBytes(16);
		data[8] = 0;
		writeFileSync(authority, authorityEntry("XDM-AUTHORIZATION-1", "", data), { mode: 0o600 });
		const { env } = await startIsolatedX11(t, asanEnv, authority);
		execFileSync("xclip", ["-selection", "clipboard", "-in", "-t", "UTF8_STRING"], {
			env,
			input: "clipboard",
			stdio: ["pipe", "ignore", "ignore"],
			timeout: 5000,
		});
		await exec(sanitizerBinary, ["text"], { env, timeout: 10000 });
	},
);

it("passes Clang static analysis", { skip: !dependenciesAvailable || !hasClang }, () => {
	for (const source of [platformSource, x11, worker, sanitizer]) {
		execFileSync("clang", [
			...flags,
			...optimized,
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
});

const profiles = ["optimized", addressSanitizers, "thread"] as const;
for (const profile of profiles) {
	describe(`native Linux clipboard (${profile})`, { skip: !dependenciesAvailable, timeout: 90000 }, () => {
		clipboardSuite(profile);
	});
}

function clipboardSuite(profile: (typeof profiles)[number]) {
	let directory: string;
	let addon: string;
	// Even an empty Node 24 process leaks 24 bytes in OpenSSL's ossl_load_builtin_compressions.
	// Node 26 has https://github.com/nodejs/node/commit/3bdd2a95b2. Always sanitize the C executables.
	const testNode =
		profile === "optimized" || (profile === addressSanitizers && Number(process.versions.node.split(".")[0]) >= 26);
	const runtime: NodeJS.ProcessEnv = {};
	if (profile === "thread") runtime.TSAN_OPTIONS = "halt_on_error=1";
	if (profile === addressSanitizers) {
		runtime.ASAN_OPTIONS = "detect_leaks=1:halt_on_error=1";
		runtime.UBSAN_OPTIONS = "halt_on_error=1:print_stacktrace=1";
	}
	// Standalone binaries link their own runtime. Only the Node addon needs ASan preloaded.
	const sanitizerEnv = { ...process.env, ...runtime };

	async function readClipboard(method: string, env: NodeJS.ProcessEnv, modulePath = addon): Promise<ReaderResult> {
		const { stdout } = await exec(process.execPath, [join(fixtures, "clipboard-reader.cjs"), modulePath, method], {
			env: { ...env, ...runtime },
			timeout: 6000,
		});
		return JSON.parse(stdout) as ReaderResult;
	}

	async function startX11(t: TestContext, authority?: string) {
		return startIsolatedX11(t, sanitizerEnv, authority);
	}

	before(() => {
		directory = mkdtempSync(join(tmpdir(), "pi-clipboard-test-"));
		const compiler = profile !== "optimized" && hasClang ? "clang" : "cc";
		const options =
			profile === "optimized"
				? optimized
				: ["-O1", `-fsanitize=${profile}`, "-fno-sanitize-recover=all", "-fno-omit-frame-pointer"];
		const build = [...flags, ...options];
		execFileSync(compiler, [...build, x11, ...libs, "-o", join(directory, "x11-test")]);
		if (profile !== "optimized") {
			execFileSync(compiler, [...build, "-rdynamic", sanitizer, ...libs, "-o", join(directory, "sanitizer-test")]);
		}
		if (testNode) {
			if (profile === addressSanitizers) {
				const arch = process.arch === "arm64" ? "aarch64" : "x86_64";
				const library = hasClang ? `libclang_rt.asan-${arch}.so` : "libasan.so";
				runtime.LD_PRELOAD = execFileSync(compiler, [`-print-file-name=${library}`], { encoding: "utf8" }).trim();
				assert.notEqual(runtime.LD_PRELOAD, library, `Missing sanitizer runtime: ${library}`);
			}
			const shared = [...build, "-shared", "-fPIC", "-fstack-protector-strong", "-Wl,-z,nodelete"];
			addon = join(directory, "linux-platform-x11.node");
			execFileSync(compiler, [...shared, platformSource, ...libs, "-o", addon]);
			execFileSync(compiler, [...shared, worker, "-ldl", "-o", join(directory, "worker-test.node")]);
		}
	});

	after(() => {
		if (directory) rmSync(directory, { recursive: true, force: true });
	});

	it("validates X11 incremental property metadata before accumulating bytes", () => {
		assert.equal(
			execFileSync(join(directory, "x11-test"), ["metadata"], { encoding: "utf8", env: sanitizerEnv }).trim(),
			"validated",
		);
	});

	it("routes unix:0 and unix:7.0 to the numbered X11 sockets", () => {
		assert.equal(
			execFileSync(join(directory, "x11-test"), ["unix-display"], { encoding: "utf8", env: sanitizerEnv }).trim(),
			"validated",
		);
	});

	for (const content of ["text", "image"]) {
		it(`frees partially received X11 ${content} after invalid metadata`, async (t) => {
			const { env } = await startX11(t);
			await startServer(t, join(directory, "x11-test"), ["invalid"], env);
			const { stdout } = await exec(join(directory, "x11-test"), [content], { env, timeout: 6000 });
			assert.equal(stdout.trim(), "clean");
		});
	}

	if (profile !== "optimized") {
		for (const content of ["text", "image"]) {
			it(`reads XDM-authenticated X11 ${content} concurrently and through the worker`, async (t) => {
				const authority = join(directory, "parallel.auth");
				const data = randomBytes(16);
				data[8] = 0;
				writeFileSync(authority, authorityEntry("XDM-AUTHORIZATION-1", "", data), { mode: 0o600 });
				const { env } = await startX11(t, authority);
				const target = content === "text" ? "UTF8_STRING" : "image/png";
				execFileSync("xclip", ["-selection", "clipboard", "-in", "-t", target], {
					env,
					input: "clipboard",
					stdio: ["pipe", "ignore", "ignore"],
					timeout: 5000,
				});
				await exec(join(directory, "sanitizer-test"), [content], { env, timeout: 10000 });
			});
		}

		for (const mode of ["disconnect", "timeout"]) {
			it(`cleans up a native worker after X11 transfer ${mode}`, async (t) => {
				const { child, env } = await startX11(t);
				const owner = await startServer(t, join(directory, "x11-test"), ["idle"], env);
				const requested = once(owner.child.stdout, "data");
				const read = exec(join(directory, "sanitizer-test"), ["error", "text"], { env, timeout: 10000 });
				await Promise.all([read, requested.then(() => mode === "disconnect" && child.kill("SIGTERM"))]);
			});
		}

		for (const content of ["text", "image"]) {
			it(`rejects and frees a stalled partial X11 ${content} transfer`, async (t) => {
				const { env } = await startX11(t);
				await startServer(t, join(directory, "x11-test"), ["partial"], env);
				await exec(join(directory, "sanitizer-test"), ["error", content], { env, timeout: 10000 });
			});
		}

		it("bounds blocked readers, shuts down stalled handshakes, and recovers", async (t) => {
			const { env } = await startX11(t);
			const socketPath = join(directory, "stalled");
			let connections = 0;
			const server = createServer((socket) => {
				socket.once("data", () => connections++);
			});
			t.after(() => {
				server.close();
			});
			server.listen(socketPath);
			await once(server, "listening");
			await exec(join(directory, "sanitizer-test"), ["stalled", env.DISPLAY], {
				env: { ...env, DISPLAY: socketPath },
				timeout: 15000,
			});
			assert.equal(connections, 2);
		});
	}

	if (!testNode) return;

	if (profile === "optimized") {
		it("loads the shipped prebuild and reads an isolated display", async (t) => {
			const { env } = await startX11(t);
			const shipped = join(
				native,
				"prebuilds",
				`linux-${process.arch}-${getLinuxLibc()}`,
				"linux-platform-x11.node",
			);
			assert.deepEqual(await readClipboard("getText", env, shipped), { ok: true, value: null });
		});
	}

	it("reads the numbered Unix display with and without a screen suffix", async (t) => {
		const { env } = await startX11(t);
		for (const DISPLAY of [`unix${env.DISPLAY}`, `unix${env.DISPLAY}.0`]) {
			assert.deepEqual(await readClipboard("getText", { ...env, DISPLAY }), { ok: true, value: null });
		}
	});

	const workerExit = profile === addressSanitizers ? "worker-natural-exit" : "worker-exit";
	for (const mode of ["concurrent", "process-exit", workerExit]) {
		it(`bounds private clipboard work and preserves cleanup: ${mode}`, async () => {
			const { stdout } = await exec(
				process.execPath,
				[join(fixtures, "clipboard-worker-test.cjs"), join(directory, "worker-test.node"), mode],
				{ env: { ...process.env, ...runtime, UV_THREADPOOL_SIZE: "2" }, timeout: 10000 },
			);
			assert.equal(stdout.trim(), "passed");
		});
	}

	it("looks up the nonzero Xauthority display number from a direct X7 socket path", async (t) => {
		const server = join(directory, "server.auth");
		const client = join(directory, "client.auth");
		const seven = authorityEntry("MIT-MAGIC-COOKIE-1", "7");
		writeFileSync(server, seven, { mode: 0o600 });
		// A wildcard lookup would select the wrong first cookie.
		writeFileSync(client, Buffer.concat([authorityEntry("MIT-MAGIC-COOKIE-1", "0"), seven]), { mode: 0o600 });
		const { env } = await startX11(t, server);
		const socket = join(directory, "X7");
		symlinkSync(`/tmp/.X11-unix/X${env.DISPLAY.slice(1)}`, socket);
		for (const DISPLAY of [socket, `unix:${socket}.0`]) {
			assert.deepEqual(
				await readClipboard("getText", { ...env, DISPLAY, XAUTHORITY: client }),
				{ ok: true, value: null },
				DISPLAY,
			);
		}
	});

	it("uses wildcard Xauthority matching for direct socket paths without a display number", async (t) => {
		const authority = join(directory, "socket.auth");
		writeFileSync(authority, authorityEntry("MIT-MAGIC-COOKIE-1", "7"), { mode: 0o600 });
		const { env } = await startX11(t, authority);
		const socket = join(directory, "display.socket");
		symlinkSync(`/tmp/.X11-unix/X${env.DISPLAY.slice(1)}`, socket);
		for (const DISPLAY of [socket, `unix:${socket}`, `unix:${relative(process.cwd(), socket)}`, `${socket}.0`]) {
			assert.deepEqual(await readClipboard("getText", { ...env, DISPLAY }), { ok: true, value: null }, DISPLAY);
		}
	});

	it("prefers valid XDM authorization even when a valid MIT record comes first", async (t) => {
		const authority = join(directory, "xdm.auth");
		const data = randomBytes(16);
		data[8] = 0;
		const xdm = authorityEntry("XDM-AUTHORIZATION-1", "", data);
		writeFileSync(authority, xdm, { mode: 0o600 });
		const { env } = await startX11(t, authority);
		assert.deepEqual(await readClipboard("getText", env), { ok: true, value: null });
		const client = join(directory, "prefer-xdm.auth");
		const mit = authorityEntry("MIT-MAGIC-COOKIE-1");
		const malformed = authorityEntry("XDM-AUTHORIZATION-1", "", Buffer.alloc(8));
		for (const records of [
			[mit, xdm],
			[malformed, mit, xdm],
		]) {
			writeFileSync(client, Buffer.concat(records), { mode: 0o600 });
			assert.deepEqual(await readClipboard("getText", { ...env, XAUTHORITY: client }), { ok: true, value: null });
		}
	});

	it("uses the MIT cookie when an earlier XDM record has a bad length or key", async (t) => {
		const server = join(directory, "mit.auth");
		const client = join(directory, "mixed.auth");
		const mit = authorityEntry("MIT-MAGIC-COOKIE-1");
		writeFileSync(server, mit, { mode: 0o600 });
		const { env } = await startX11(t, server);
		for (const data of [Buffer.alloc(8), Buffer.alloc(16, 1)]) {
			const xdm = authorityEntry("XDM-AUTHORIZATION-1", "", data);
			writeFileSync(client, Buffer.concat([xdm, mit]), { mode: 0o600 });
			assert.deepEqual(await readClipboard("getText", { ...env, XAUTHORITY: client }), { ok: true, value: null });
		}
	});

	for (const protocol of ["tcp", "inet", "inet6", "unix"]) {
		it(`honors ${protocol}/ with an empty DISPLAY host when both transports are available`, async (t) => {
			const connections: string[] = [];
			function listener(transport: string) {
				const server = createServer((socket) => {
					connections.push(transport);
					socket.destroy();
				});
				t.after(() => {
					server.close();
				});
				return server;
			}
			const tcp = listener("tcp");
			tcp.listen(0, protocol === "inet6" ? "::1" : "127.0.0.1");
			await once(tcp, "listening");
			const address = tcp.address();
			assert.ok(address && typeof address !== "string" && address.port > 6000);
			const display = address.port - 6000;
			const local = listener("unix");
			local.listen(`\0/tmp/.X11-unix/X${display}`);
			await once(local, "listening");
			await readClipboard("getText", { ...process.env, DISPLAY: `${protocol}/:${display}` });
			assert.deepEqual(connections, [protocol === "unix" ? "unix" : "tcp"]);
		});
	}

	for (const method of ["getText", "getImage"]) {
		it(`keeps JS responsive during stalled X11 connection setup: ${method}`, async (t) => {
			const sockets = new Set<Socket>();
			let connections = 0;
			const server = createServer((socket) => {
				connections++;
				sockets.add(socket);
				socket.on("data", () => {}); // Accept setup bytes without replying.
				const timer = setTimeout(() => socket.destroy(), 300);
				t.after(() => clearTimeout(timer));
				socket.on("close", () => sockets.delete(socket));
			});
			t.after(async () => {
				for (const socket of sockets) socket.destroy();
				await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
			});
			server.listen(0, "127.0.0.1");
			await once(server, "listening");
			const address = server.address();
			assert.ok(address && typeof address !== "string" && address.port > 6000);
			const env = { ...process.env, DISPLAY: `127.0.0.1:${address.port - 6000}` };
			const started = performance.now();
			const result = await readClipboard(method, env);
			assert.ok(performance.now() - started < 3500, "The worker must return after the connection closes");
			assert.deepEqual(result, { ok: true, unavailable: true });
			assert.ok(connections > 0, "The helper must reach the stalled X11 server");
			assert.equal(sockets.size, 0, "The failed connection must be closed");
		});
	}

	it("recovers a stalled X11 read after the abandoned connection closes", async (t) => {
		const retry = await startX11(t);
		const sockets = new Set<Socket>();
		let connections = 0;
		const server = createServer((socket) => {
			connections++;
			sockets.add(socket);
			socket.on("data", () => {}); // Accept setup bytes without replying.
			socket.on("close", () => sockets.delete(socket));
		});
		t.after(async () => {
			for (const socket of sockets) socket.destroy();
			await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
		});
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const address = server.address();
		assert.ok(address && typeof address !== "string" && address.port > 6000);
		const env = { ...process.env, DISPLAY: `127.0.0.1:${address.port - 6000}` };
		const started = performance.now();
		const child = spawn(
			process.execPath,
			[join(fixtures, "clipboard-reader.cjs"), addon, "getText", retry.env.DISPLAY],
			{ env: { ...env, ...runtime }, stdio: ["ignore", "pipe", "pipe", "ipc"], timeout: 6000 },
		);
		t.after(() => {
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		});
		assert.ok(child.stdout && child.stderr, "The clipboard reader must expose its output");
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (data: Buffer) => {
			stdout += data.toString();
		});
		child.stderr.on("data", (data: Buffer) => {
			stderr += data.toString();
		});
		const closed = once(child, "close");
		const firstEvent = await Promise.race([
			once(child, "message").then(([message]) => ({ message })),
			closed.then(([code, signal]) => ({ code, signal })),
		]);
		if (!("message" in firstEvent)) {
			assert.fail(
				`The clipboard reader exited before timing out (${firstEvent.code ?? firstEvent.signal}): ${stderr || stdout}`,
			);
		}
		assert.equal(firstEvent.message, "timed-out");
		assert.ok(performance.now() - started < 3500, "The worker must time out while the server is still stalled");
		// Keep the reader alive until the server observes the shutdown, so process exit cannot hide a leaked socket.
		const closeDeadline = performance.now() + 1000;
		while (sockets.size > 0) {
			assert.ok(performance.now() < closeDeadline, "The abandoned X11 socket must close before the reader exits");
			await delay(10);
		}
		assert.equal(child.exitCode, null, "The reader must still be running when the abandoned socket closes");
		assert.ok(child.send("retry"), "The reader must accept the retry signal");
		const [code, signal] = await closed;
		assert.equal(code, 0, `The clipboard reader exited with ${code ?? signal}: ${stderr}`);
		// An empty clipboard (null) distinguishes a successful retry from unavailable (undefined).
		assert.deepEqual(JSON.parse(stdout) as ReaderResult, { ok: true, value: null });
		assert.ok(performance.now() - started < 3500, "The retry must not stall");
		assert.ok(connections > 0, "The helper must reach the stalled X11 server");
	});

	it("decodes X11 STRING as Latin-1", async (t) => {
		const { env } = await startX11(t);
		execFileSync("xclip", ["-selection", "clipboard", "-in", "-t", "STRING"], {
			env,
			input: Buffer.from("café £ÿ", "latin1"),
			stdio: ["pipe", "ignore", "ignore"],
			timeout: 5000,
		});
		const result = await readClipboard("getText", env);
		assert.equal(result.ok, true, result.error);
		assert.equal(result.value, "café £ÿ");
	});

	it("reads UTF8_STRING when X11 TARGETS is refused", async (t) => {
		const { env } = await startX11(t);
		await startServer(t, join(directory, "x11-test"), ["direct-text"], env);
		const result = await readClipboard("getText", env);
		assert.equal(result.ok, true, result.error);
		assert.equal(result.value, "café 日本語");
	});

	it("returns null for empty X11 clipboards and text-only selections", async (t) => {
		const { env } = await startX11(t);
		assert.deepEqual(await readClipboard("getText", env), { ok: true, value: null });
		assert.deepEqual(await readClipboard("getImage", env), { ok: true, value: null });
		execFileSync("xclip", ["-selection", "clipboard", "-in", "-t", "UTF8_STRING"], {
			env,
			input: "text only",
			stdio: ["pipe", "ignore", "ignore"],
			timeout: 5000,
		});
		assert.deepEqual(await readClipboard("getImage", env), { ok: true, value: null });
	});

	it("preserves X11 Unicode and incremental text/image transfers", async (t) => {
		const { env } = await startX11(t);
		for (const [target, method, bytes] of [
			["UTF8_STRING", "getText", Buffer.from("café 日本語")],
			["UTF8_STRING", "getText", Buffer.alloc(4 * 1024 * 1024, 120)],
			["image/png", "getImage", Buffer.alloc(4 * 1024 * 1024, 123)],
		] as const) {
			execFileSync("xclip", ["-selection", "clipboard", "-in", "-t", target], {
				env,
				input: bytes,
				stdio: ["pipe", "ignore", "ignore"],
				timeout: 5000,
			});
			const result = await readClipboard(method, env);
			assert.equal(result.ok, true, result.error);
			assert.equal(result.length, bytes.length);
			assert.equal(result.hash, createHash("sha256").update(bytes).digest("hex"));
		}
	});

	for (const mode of ["disconnect", "timeout"]) {
		it(`reports X11 transfer ${mode} as an exception, not an unavailable display`, async (t) => {
			const { child, env } = await startX11(t);
			const owner = await startServer(t, join(directory, "x11-test"), ["idle"], env);
			const requested = once(owner.child.stdout, "data");
			const started = performance.now();
			const result = readClipboard("getText", env);
			await requested;
			if (mode === "disconnect") child.kill("SIGTERM");
			const failure = await result;
			assert.equal(failure.ok, false);
			assert.match(failure.error ?? "", /X11 clipboard/);
			assert.ok(performance.now() - started < 3500, "The transfer must share the 2-second deadline");
		});
	}

	for (const content of ["text", "image"]) {
		it(`times out stalled X11 ${content} after a partial transfer without blocking JS`, async (t) => {
			const { env } = await startX11(t);
			await startServer(t, join(directory, "x11-test"), ["partial"], env);
			const started = performance.now();
			const result = await readClipboard(content === "text" ? "getText" : "getImage", env);
			assert.equal(result.ok, false);
			assert.match(result.error ?? "", /X11 clipboard/);
			assert.ok(performance.now() - started < 3500);
		});
	}
}
