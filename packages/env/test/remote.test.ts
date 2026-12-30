import { execFileSync, spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { type FileChange, getOrThrow, type ShellOutputInfo } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { afterAll, describe, expect, it, vi } from "vitest";
import { Connection, nodePlatform } from "../src/connection.ts";
import { RemoteExecutionEnv } from "../src/remote-env.ts";
import { daemon } from "./daemon.ts";

const context = BACKGROUND_CONTEXT;
const connections: Connection[] = [];
const dirs: string[] = [];
// Deleting the large listing and watch-overflow trees takes longer than the default hook timeout on Windows.
afterAll(() => {
	for (const connection of connections) connection.close();
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true, maxRetries: 50, retryDelay: 100 });
}, 60_000);

/**
 * A shell command part that starts one Node process running `script`. The process first tells the shell, through the
 * `ready` pipe, that it runs: the shell then exits, and what the script writes arrives after the exit without the
 * process's start counting as silence.
 */
function descendantWriter(script: string): string {
	return `${JSON.stringify(process.execPath)} -e 'require("fs").writeFileSync("ready","\\n");${script}'`;
}

// Ten ticks 20 ms apart, for longer than the grace after exit. A shell loop that starts a `sleep` per tick left gaps
// longer than the grace on slow runners.
const TICK_WRITER = descendantWriter(
	'let i=0;const t=setInterval(()=>{process.stdout.write("tick"+ ++i+"\\n");if(i===10)clearInterval(t)},20)',
);

function environment(): { env: RemoteExecutionEnv; connection: Connection } {
	const cwd = mkdtempSync(join(tmpdir(), "pi-env-remote-"));
	dirs.push(cwd);
	const connection = new Connection({ command: [daemon] });
	connections.push(connection);
	return {
		env: new RemoteExecutionEnv({ os: process.platform, arch: process.arch, connection, id: "pi-env:test", cwd }),
		connection,
	};
}

describe("RemoteExecutionEnv", () => {
	it("continues a full text read past the opening size when the file grew, like Node", async () => {
		const { env, connection } = environment();
		writeFileSync(join(env.cwd, "growing.txt"), "a".repeat(512 * 1024 + 1));
		const content = `\ufeff${"é".repeat(512 * 1024)}end`;
		const request = connection.request.bind(connection);
		const spy = vi.spyOn(connection, "request").mockImplementation(async (...args) => {
			const reply = await request(...args);
			if (args[0] === "open") writeFileSync(join(env.cwd, "growing.txt"), content);
			return reply;
		});
		try {
			expect(getOrThrow(await env.readTextFile("growing.txt", context))).toBe(content);
		} finally {
			spy.mockRestore();
		}
	});

	it("retries an aborted long-line read without losing buffered text or split UTF-8", async () => {
		const { env, connection } = environment();
		const first = `${"a".repeat(65_532)}é${"x".repeat(131_072)}\r`;
		const final = "é".repeat(65_536);
		getOrThrow(
			await env.writeFile(
				"lines.txt",
				Buffer.concat([Buffer.from(`\ufeff${first}\n\n${final}`), Buffer.from([0xe2, 0x82])]),
				context,
			),
		);
		const reader = getOrThrow(await env.openTextLineReader("lines.txt", context));
		const controller = new AbortController();
		const request = connection.request.bind(connection);
		let reads = 0;
		const spy = vi.spyOn(connection, "request").mockImplementation(async (...args) => {
			const reply = await request(...args);
			if (args[0] === "pread" && ++reads === 2) controller.abort();
			return reply;
		});
		try {
			expect(await reader.readLine(withAbortSignal(controller.signal, context))).toMatchObject({
				ok: false,
				error: { code: "aborted" },
			});
			expect(getOrThrow(await reader.readLine(context))).toEqual({ text: first, terminated: true });
			expect(getOrThrow(await reader.readLine(context))).toEqual({ text: "", terminated: true });
			expect(getOrThrow(await reader.readLine(context))).toEqual({ text: `${final}\ufffd`, terminated: false });
			expect(getOrThrow(await reader.readLine(context))).toBeUndefined();
		} finally {
			spy.mockRestore();
			await reader.close(context);
		}
	});

	// https://github.com/earendil-works/pi/issues/10516
	it("reports overflow for an oversized watch change without losing the connection or watcher", async () => {
		const { env: base, connection } = environment();
		const env = new RemoteExecutionEnv({
			os: process.platform,
			arch: process.arch,
			connection,
			id: base.id,
			cwd: base.cwd,
			watch: { mode: "polling", pollIntervalMs: 200 },
		});
		const watched = join(env.cwd, "watched");
		const staged = join(env.cwd, "staged");
		const windows = process.platform === "win32";
		const directory = "d".repeat(windows ? 10 : 180);
		const leaf = join(staged, directory, directory);
		mkdirSync(watched);
		mkdirSync(leaf, { recursive: true });
		// On POSIX, escaping makes the JSON exceed the budget even though the raw paths fit.
		// On Windows, multibyte names exceed the frame budget without crossing legacy path-length limits.
		const suffix = windows
			? "漢".repeat(Math.min(180, 240 - join(watched, directory, directory, "000000").length))
			: `${"\x01".repeat(220)}é`;
		const sample = join(watched, directory, directory, `000000${suffix}`);
		const frameLimit = 16 * 1024 * 1024;
		const count = Math.ceil(frameLimit / (Buffer.byteLength(JSON.stringify(sample)) + 1)) + 100;
		const paths: string[] = [];
		for (let index = 0; index < count; index++) {
			const name = `${index}`.padStart(6, "0") + suffix;
			writeFileSync(join(leaf, name), "");
			paths.push(join(watched, directory, directory, name));
		}
		expect(Buffer.byteLength(JSON.stringify({ kind: "change", paths }))).toBeGreaterThan(frameLimit);
		if (!windows) {
			expect(paths.reduce((bytes, path) => bytes + Buffer.byteLength(path), 0)).toBeLessThan(frameLimit);
		}
		const changes: FileChange[] = [];
		const watcher = getOrThrow(
			await env.watch([{ path: watched, recursive: true }], (change) => changes.push(change), context),
		);
		const { pid } = await connection.info();
		try {
			renameSync(join(staged, directory), join(watched, directory));
			getOrThrow(await env.fileInfo(sample, withAbortSignal(AbortSignal.timeout(5000), context)));
			await expect.poll(() => changes.some((change) => change.kind === "overflow"), { timeout: 15_000 }).toBe(true);
			expect(watcher.mode).toBe("polling");
			getOrThrow(await env.fileInfo(watched, withAbortSignal(AbortSignal.timeout(5000), context)));
			expect((await connection.info()).pid).toBe(pid);
			const followup = join(watched, "followup.txt");
			writeFileSync(followup, "still watching");
			await expect
				.poll(() => changes.some((change) => change.kind === "paths" && change.paths.includes(followup)), {
					timeout: 15_000,
				})
				.toBe(true);
		} finally {
			// Closing the transport also releases a stalled pre-fix watch request.
			connection.close();
			await watcher.stop(context);
		}
	}, 60_000);

	it("transfers only about a window of output a caller keeps, with exact counts", async () => {
		const { env } = environment();
		const total = 5_000_000;
		let delivered = 0;
		let skipped = 0;
		let tail = "";
		const result = await env.exec(
			["sh", "-c", `yes 0123456789abcdef | head -c ${total}`],
			{
				window: { maxBytes: 1000, maxLines: 20, minIntervalMs: 20, bytesPerSecond: 1_000_000 },
				onOutput: (text: string, _context, info: ShellOutputInfo) => {
					delivered += Buffer.byteLength(text);
					if (info.skipped) {
						skipped += info.skipped.bytes;
						tail = "";
					}
					tail += text;
				},
			},
			context,
		);
		expect(getOrThrow(result).exitCode).toBe(0);
		expect(delivered + skipped).toBe(total);
		expect(skipped).toBeGreaterThan(0);
		expect(delivered).toBeLessThan(total / 10);
		// After the last skip comes everything to the end, more than the window.
		const full = "0123456789abcdef\n".repeat(Math.ceil(total / 17)).slice(0, total);
		expect(full.endsWith(tail)).toBe(true);
		expect(tail.length > 1000 || tail.split("\n").length - 1 > 20).toBe(true);
	}, 60_000);

	it("aborts commands cancelled right after they are sent", async () => {
		const { env } = environment();
		const started = Date.now();
		for (let attempt = 0; attempt < 20; attempt++) {
			const controller = new AbortController();
			const running = env.exec(["sleep", "5"], undefined, withAbortSignal(controller.signal, context));
			if (attempt % 2 === 0) controller.abort();
			else setTimeout(() => controller.abort(), attempt % 5);
			const result = await running;
			expect(result.ok ? "ok" : result.error.code).toBe("aborted");
		}
		expect(Date.now() - started).toBeLessThan(10_000);
	}, 30_000);

	it("reports the remote system in Node's names", async () => {
		const { connection } = environment();
		const { platform, arch } = nodePlatform(await connection.info());
		expect(platform).toBe(process.platform);
		// CI runs the darwin-x64 release daemon on arm64 macOS through Rosetta, so it reports x64 to arm64 Node.
		const rosetta = process.platform === "darwin" && process.arch === "arm64" && arch === "x64";
		if (!rosetta) expect(arch).toBe(process.arch);
		expect(nodePlatform({ os: "windows", arch: "aarch64" })).toEqual({ platform: "win32", arch: "arm64" });
		expect(nodePlatform({ os: "macos", arch: "x86_64" })).toEqual({ platform: "darwin", arch: "x64" });
		const target = RemoteExecutionEnv.target({ os: "windows", arch: "aarch64" });
		const env = new RemoteExecutionEnv({ connection, id: "pi-env:target", cwd: "C:\\", ...target });
		expect([env.os, env.arch]).toEqual(["win32", "arm64"]);
	});

	it("reports POSIX permissions without file type bits on local and remote files and directory entries", async () => {
		const { env } = environment();
		const file = join(env.cwd, "private");
		writeFileSync(file, "log");
		const mode = process.platform === "win32" ? undefined : 0o640;
		if (mode !== undefined) chmodSync(file, mode);
		const local = new NodeExecutionEnv({ cwd: env.cwd });
		for (const at of [local, env]) {
			expect(getOrThrow(await at.fileInfo(file, context)).mode).toBe(mode);
			const entries = getOrThrow(await at.listDir(env.cwd, context));
			expect(entries.map((entry) => [entry.name, entry.mode])).toEqual([["private", mode]]);
		}
	});

	it("reports listFiles as not supported by daemons released before it", async () => {
		const { env } = environment();
		expect((await env.connection.info()).features).toContain("listFiles");
		const connection = new Connection({ command: [process.execPath, join(import.meta.dirname, "old-daemon.ts")] });
		connections.push(connection);
		const old = new RemoteExecutionEnv({
			os: process.platform,
			arch: process.arch,
			connection,
			id: "pi-env:old",
			cwd: env.cwd,
		});
		const listed = await old.listFiles(".", undefined, context);
		expect(listed.ok ? "ok" : listed.error.code).toBe("not_supported");
	});

	it("reports flushDir as not supported by daemons released before it, and flushes a directory with a newer one", async () => {
		const { env } = environment();
		expect((await env.connection.info()).features).toContain("fsyncdir");
		expect(await env.flushDir(".", context)).toEqual({ ok: true, value: undefined });
		const connection = new Connection({ command: [process.execPath, join(import.meta.dirname, "old-daemon.ts")] });
		connections.push(connection);
		const old = new RemoteExecutionEnv({
			os: process.platform,
			arch: process.arch,
			connection,
			id: "pi-env:old",
			cwd: env.cwd,
		});
		const flushed = await old.flushDir(".", context);
		expect(flushed.ok ? "ok" : flushed.error.code).toBe("not_supported");
	});

	it("answers flushDir with a FileError, never a rejection, when aborted or when the daemon cannot start", async () => {
		const { env } = environment();
		// The feature check runs inside the error handling, so a failure while asking is a FileError too.
		const aborted = await env.flushDir(".", withAbortSignal(AbortSignal.abort(), context));
		expect(aborted.ok ? "ok" : aborted.error.code).toBe("aborted");
		const connection = new Connection({ command: [join(tmpdir(), "no-such-pi-env-daemon")] });
		connections.push(connection);
		const missing = new RemoteExecutionEnv({
			os: process.platform,
			arch: process.arch,
			connection,
			id: "pi-env:missing",
			cwd: env.cwd,
		});
		const failed = await missing.flushDir(".", context);
		expect(failed.ok).toBe(false);
	});

	it.skipIf(process.platform === "win32")("refuses a FIFO in flushDir at once instead of blocking on it", async () => {
		const { env } = environment();
		execFileSync("mkfifo", [join(env.cwd, "pipe")]);
		// Opening the path before checking its kind would block on a FIFO.
		const flushed = await env.flushDir("pipe", context);
		expect(flushed.ok ? "ok" : flushed.error.code).toBe("not_directory");
	});

	it("cancels a listing in the daemon", async () => {
		const { env, connection } = environment();
		for (let dir = 0; dir < 100; dir++) {
			mkdirSync(join(env.cwd, `d${dir}`));
			for (let file = 0; file < 100; file++) writeFileSync(join(env.cwd, `d${dir}`, `f${file}`), "");
		}
		// The cancel follows the request at once, bypassing the client's own abort check, so the daemon stops the walk.
		const controller = new AbortController();
		controller.abort();
		const cancelled = connection.request("listFiles", { path: env.cwd }, { signal: controller.signal });
		await expect(cancelled).rejects.toMatchObject({ code: "aborted" });
		const listed = getOrThrow(await env.listFiles(".", undefined, context));
		expect([listed.entries.length, listed.truncated]).toEqual([10_100, false]);
		const bounded = getOrThrow(await env.listFiles(".", { maxEntries: 5000 }, context));
		expect([bounded.entries.length, bounded.truncated]).toEqual([5000, true]);
		// Creating 10,000 files takes 5 s on Windows CI, now and then over 30 s; the listings take under 0.2 s.
	}, 120_000);

	it("times out a command that produces no output", async () => {
		const { env } = environment();
		const started = Date.now();
		const result = await env.exec(["sleep", "5"], { timeout: 0.3 }, context);
		expect(result.ok ? "ok" : result.error.code).toBe("timeout");
		expect(Date.now() - started).toBeLessThan(3000);
	});

	// As NodeExecutionEnv does, the daemon reads what descendants write after the shell exits while they keep writing;
	// once they fall silent, a descendant that still holds the pipes no longer keeps the command waiting.
	it.skipIf(process.platform === "win32")(
		"reads what descendants write after the shell exits and settles once they fall silent",
		async () => {
			const { env } = environment();
			let output = "";
			const started = Date.now();
			try {
				const result = await env.exec(
					`echo $$ > group.pid; mkfifo ready; sleep 3 & ${TICK_WRITER} & read _ < ready; exit 3`,
					{
						onOutput: (text: string) => {
							output += text;
						},
					},
					context,
				);
				expect(getOrThrow(result)).toEqual({ exitCode: 3 });
				expect(output).toBe(Array.from({ length: 10 }, (_, index) => `tick${index + 1}\n`).join(""));
				// Well before the silent `sleep 3` releases the pipes.
				expect(Date.now() - started).toBeLessThan(2000);
			} finally {
				// `sleep 3` outlives the command; end what is left of its process group.
				try {
					process.kill(-Number.parseInt(readFileSync(join(env.cwd, "group.pid"), "utf8"), 10), "SIGKILL");
				} catch {}
			}
		},
	);

	// While the output link is backed up, the daemon's readers wait for it to drain. That wait is not silence: GitHub CI
	// lost a command's final output when the post-exit grace expired during it (fitchmultz/pi#312).
	it.skipIf(process.platform === "win32")(
		"keeps reading after the shell exits while the output link is backed up",
		async () => {
			const { env } = environment();
			// After the shell exits, a descendant writes more than the 4 MiB of unsent output at which the daemon's reader
			// waits, then a dot every 5 ms for 1.5 seconds: longer than the stall below, on a runner of any speed.
			const size = 4.5 * 1024 * 1024;
			const dots = 300;
			const writer = descendantWriter(
				`process.stdout.write(Buffer.alloc(${size},"0123456789abcdef\\n"));let n=0;const t=setInterval(()=>{process.stdout.write(".");if(++n===${dots}){clearInterval(t);process.stdout.write("END")}},5)`,
			);
			const stall = new Int32Array(new SharedArrayBuffer(4));
			let output = "";
			const result = await env.exec(
				`mkfifo ready; ${writer} & read _ < ready; exit 0`,
				{
					onOutput: (text: string) => {
						// Blocking the event loop for a second, far longer than the grace, backs up the link behind it.
						if (output === "") Atomics.wait(stall, 0, 0, 1000);
						output += text;
					},
				},
				context,
			);
			expect(getOrThrow(result)).toEqual({ exitCode: 0 });
			expect(output.length).toBe(size + dots + "END".length);
			expect(output.endsWith("END")).toBe(true);
		},
		30_000,
	);

	// #11613. Unix only, as for NodeExecutionEnv: the shell is `sh -c`, which Windows has as Git Bash at best.
	it.skipIf(process.platform === "win32")(
		"gives the exit code and run time of a command that exited before a timeout its background output reached",
		async () => {
			const { env } = environment();
			const ticker = `"${process.execPath}" -e "setInterval(() => console.log('tick'), 20)"`;
			const result = await env.exec(`${ticker} & sleep 0.2; exit 3`, { timeout: 1 }, context);
			expect(result).toMatchObject({ ok: false, error: { code: "timeout", exited: { exitCode: 3 } } });
			const afterMs = result.ok ? undefined : result.error.exited?.afterMs;
			// Below the sleep: the shell already runs while the daemon's spawn returns, and the clock starts after that.
			expect(afterMs).toBeGreaterThanOrEqual(100);
			expect(afterMs).toBeLessThan(1000);
		},
	);

	// #12704: Git Bash cuts quoted arguments after about 8 KB and splits unquoted ones at newlines.
	it("runs shell commands in full that Git Bash would cut or split as an argument", async () => {
		const { env } = environment();
		let output = "";
		const onOutput = (text: string) => {
			output += text;
		};
		const long = `printf 'START\\n'; # ${"a ".repeat(10_000)}\ntrue\nprintf '%s\\n' "\${PI_BASH_COMMAND-unset}" DONE`;
		expect(getOrThrow(await env.exec(long, { onOutput }, context)).exitCode).toBe(0);
		expect(output).toBe("START\nunset\nDONE\n");
		// Split at the newline, `bash -c true` would run with `$0` set to `false` and exit 0.
		expect(getOrThrow(await env.exec("true\nfalse", undefined, context)).exitCode).toBe(1);
	});

	// The daemon used to die on Connection.close()'s SIGTERM before killing its commands.
	it.skipIf(process.platform === "win32")("kills running commands when the connection closes", async () => {
		const { env, connection } = environment();
		const pid = Promise.withResolvers<number>();
		const running = env.exec(
			["sh", "-c", "echo $$; exec sleep 30"],
			{ onOutput: (text: string) => pid.resolve(Number.parseInt(text, 10)) },
			context,
		);
		const command = await pid.promise;
		connection.close();
		await running;
		const alive = () => {
			try {
				process.kill(command, 0);
				return true;
			} catch {
				return false;
			}
		};
		const deadline = Date.now() + 5000;
		while (alive() && Date.now() < deadline) await new Promise((done) => setTimeout(done, 50));
		expect(alive()).toBe(false);
	});

	it("fails requests on handles of a lost connection instead of reaching the new daemon", async () => {
		const { env, connection } = environment();
		getOrThrow(await env.writeFile("a.txt", "AAA", context));
		getOrThrow(await env.writeFile("b.txt", "BBB", context));
		const a = getOrThrow(await env.openBinaryReader("a.txt", undefined, context));
		const { pid } = await connection.info();
		process.kill(pid, "SIGKILL");
		await new Promise((done) => setTimeout(done, 300));
		// The new daemon numbers its handles from 1 again.
		const b = getOrThrow(await env.openBinaryReader("b.txt", undefined, context));
		expect((await connection.info()).pid).not.toBe(pid);
		const stale = await a.read(0, 3, context);
		expect(stale.ok ? new TextDecoder().decode(stale.value) : stale.error.code).toBe("unknown");
		expect(new TextDecoder().decode(getOrThrow(await b.read(0, 3, context)))).toBe("BBB");
		await a.close(context);
		await b.close(context);
	});

	it("computes the command at each start and retries a start that failed", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "pi-env-remote-"));
		dirs.push(cwd);
		let starts = 0;
		const connection = new Connection({
			command: async () => {
				starts++;
				if (starts === 1) throw new Error("ssh gpu-box failed: Network is unreachable");
				return [daemon];
			},
		});
		connections.push(connection);
		const env = new RemoteExecutionEnv({
			os: process.platform,
			arch: process.arch,
			connection,
			id: "pi-env:test",
			cwd,
		});
		const offline = await env.readTextFile("missing.txt", context);
		expect(offline.ok ? "ok" : [offline.error.code, offline.error.message]).toEqual([
			"unknown",
			"ssh gpu-box failed: Network is unreachable",
		]);
		const command = await env.exec(["sh", "-c", "exit 0"], undefined, context);
		expect(command.ok ? command.value.exitCode : command.error.code).toBe(0);
		expect(starts).toBe(2);
	});

	it("writes and reads files larger than one transfer chunk in order", async () => {
		const { env } = environment();
		const content = new Uint8Array(3_500_017);
		for (let index = 0; index < content.length; index++) content[index] = (index * 7919) % 251;
		getOrThrow(await env.writeFile("big.bin", content, context));
		getOrThrow(await env.appendFile("big.bin", content, context));
		const read = getOrThrow(await env.readBinaryFile("big.bin", context));
		expect(read.length).toBe(content.length * 2);
		expect(Buffer.compare(Buffer.from(read.subarray(0, content.length)), Buffer.from(content))).toBe(0);
		expect(Buffer.compare(Buffer.from(read.subarray(content.length)), Buffer.from(content))).toBe(0);
		const reader = getOrThrow(await env.openBinaryReader("big.bin", undefined, context));
		const range = getOrThrow(await reader.read(1_000_003, 2_000_000, context));
		await reader.close(context);
		expect(Buffer.compare(Buffer.from(range), Buffer.from(read.subarray(1_000_003, 3_000_003)))).toBe(0);
	}, 60_000);

	it("returns zero-copy Buffer views in readBinaryFile and decodes subarray/multi-chunk UTF-8 in readTextFile", async () => {
		const { env, connection } = environment();
		const backing = Buffer.from("XXXXhello 🌍!YYYY", "utf8");
		const view = new Uint8Array(backing.buffer, backing.byteOffset + 4, backing.byteLength - 8);
		const request = connection.request.bind(connection);
		const spy = vi.spyOn(connection, "request").mockImplementation(async (op, json, options) => {
			if (op === "open") {
				return {
					json: {
						handle: 99,
						stat: { name: "zero.bin", kind: "file", size: view.byteLength, mtimeSec: 0, mtimeNsec: 0 },
					},
					payload: new Uint8Array(0),
					session: await connection.session(),
				};
			}
			if (op === "pread") {
				return { json: {}, payload: view, session: await connection.session() };
			}
			if (op === "close") {
				return { json: {}, payload: new Uint8Array(0), session: await connection.session() };
			}
			return request(op, json, options);
		});
		try {
			const binary = getOrThrow(await env.readBinaryFile("zero.bin", context));
			expect(Buffer.isBuffer(binary)).toBe(true);
			expect(binary.buffer).toBe(view.buffer);
			expect(binary.byteOffset).toBe(view.byteOffset);
			expect(binary.byteLength).toBe(view.byteLength);
			expect(getOrThrow(await env.readTextFile("zero.bin", context))).toBe("hello 🌍!");
		} finally {
			spy.mockRestore();
		}

		// Multi-chunk readTextFile with a 4-byte UTF-8 character split across the 512 KiB boundary.
		const multi = `${"a".repeat(512 * 1024 - 2)}🌍${"b".repeat(100)}`;
		getOrThrow(await env.writeFile("split-utf8.txt", multi, context));
		expect(getOrThrow(await env.readTextFile("split-utf8.txt", context))).toBe(multi);
	});

	it("skips UTF-8 decoding of exec output events when onOutput is omitted or payload is empty", async () => {
		const replyFrame = (type: number, id: number, json: Record<string, unknown>, payload?: Uint8Array): Buffer => {
			const body = Buffer.from(JSON.stringify(json));
			const extra = payload ?? new Uint8Array(0);
			const header = Buffer.alloc(13);
			header.writeUInt32BE(9 + body.length + extra.length, 0);
			header.writeUInt8(type, 4);
			header.writeUInt32BE(id, 5);
			header.writeUInt32BE(body.length, 9);
			return Buffer.concat([header, body, extra]);
		};
		let decodeCalls = 0;
		const origToString = Buffer.prototype.toString;
		const connection = new Connection({
			transport: async (token, events) => {
				events.data(Buffer.from(`PI-ENV ${token}\n`));
				return {
					write(data) {
						const bytes = Buffer.from(data);
						if (bytes[4] !== 1) return;
						const id = bytes.readUInt32BE(5);
						const { op, command } = JSON.parse(bytes.toString("utf8", 13, 13 + bytes.readUInt32BE(9))) as {
							op: string;
							command?: string;
						};
						if (op === "hello") {
							events.data(
								replyFrame(2, id, {
									protocol: 1,
									os: "linux",
									arch: "x86_64",
									home: "/",
									tmpdir: "/tmp",
									separator: "/",
									cwd: "/",
									driveCwds: {},
									pid: 1,
								}),
							);
						} else if (op === "exec") {
							const payload = command === "empty" ? new Uint8Array(0) : Buffer.from("output-bytes");
							const spy = vi.spyOn(Buffer.prototype, "toString").mockImplementation(function (
								this: Buffer,
								...args: unknown[]
							): string {
								if (args.length === 1 && args[0] === "utf8") {
									decodeCalls++;
								}
								return Reflect.apply(origToString, this, args) as string;
							});
							try {
								events.data(replyFrame(4, id, { kind: "output", stream: "stdout" }, payload));
							} finally {
								spy.mockRestore();
							}
							events.data(replyFrame(2, id, { exitCode: 0 }));
						}
					},
					close() {},
				};
			},
		});
		connections.push(connection);
		const env = new RemoteExecutionEnv({ os: "linux", arch: "x64", connection, id: "pi-env:no-decode", cwd: "/" });
		// Without onOutput: payload is never decoded to UTF-8.
		expect(getOrThrow(await env.exec("noisy", undefined, context)).exitCode).toBe(0);
		expect(decodeCalls).toBe(0);
		// With onOutput and empty payload: neither decoded nor delivered.
		const received: string[] = [];
		expect(getOrThrow(await env.exec("empty", { onOutput: (text) => received.push(text) }, context)).exitCode).toBe(
			0,
		);
		expect(decodeCalls).toBe(0);
		expect(received).toEqual([]);
		// With onOutput and non-empty payload: decoded once and delivered.
		expect(getOrThrow(await env.exec("noisy", { onOutput: (text) => received.push(text) }, context)).exitCode).toBe(
			0,
		);
		expect(decodeCalls).toBe(1);
		expect(received).toEqual(["output-bytes"]);
	});
});

// ERNDL-2001: a large edit over a dropped connection used to leave the remote file truncated.
describe("RemoteExecutionEnv staged writes", () => {
	const before = "before\n";
	const large = new Uint8Array(3_500_017).fill(120);

	/** An environment with `big.txt` holding `before`; `onFirstChunk` runs as the chunk after the first is sent. */
	function staged(onFirstChunk: (connection: Connection) => Promise<void> | void) {
		const { env, connection } = environment();
		writeFileSync(join(env.cwd, "big.txt"), before);
		const request = connection.request.bind(connection);
		let first = true;
		vi.spyOn(connection, "request").mockImplementation(async (op, json, options) => {
			if ((op === "stageChunk" || op === "writeChunk") && first) {
				first = false;
				await onFirstChunk(connection);
			}
			return request(op, json, options);
		});
		return { env, connection, file: join(env.cwd, "big.txt") };
	}

	it("leaves the file as it was when the connection is lost midway", async () => {
		const { env, file } = staged(async (connection) => {
			process.kill((await connection.info()).pid, "SIGKILL");
		});
		const written = await env.writeFile("big.txt", large, context);
		expect(written.ok ? "ok" : written.error.code).toBe("unknown");
		expect(readFileSync(file, "utf8")).toBe(before);
	});

	it("leaves the file as it was when the write is aborted midway", async () => {
		const controller = new AbortController();
		const { env, file } = staged(() => controller.abort());
		const written = await env.writeFile("big.txt", large, withAbortSignal(controller.signal, context));
		expect(written.ok ? "ok" : written.error.code).toBe("aborted");
		expect(readFileSync(file, "utf8")).toBe(before);
	});

	it("finishes an unstaged append before reporting cancellation", async () => {
		const controller = new AbortController();
		const { env, file } = staged(() => controller.abort());
		const written = await env.appendFile("big.txt", large, withAbortSignal(controller.signal, context));
		expect(written.ok ? "ok" : written.error.code).toBe("aborted");
		expect(readFileSync(file).equals(Buffer.concat([Buffer.from(before), large]))).toBe(true);
	});

	it("reports a completed overwrite as successful after cancellation on a daemon without stagedWrite", async () => {
		const controller = new AbortController();
		const { env, connection } = staged(() => controller.abort());
		const info = connection.info.bind(connection);
		vi.spyOn(connection, "info").mockImplementation(async (signal) => {
			const { features, ...rest } = await info(signal);
			return { ...rest, features: features?.filter((feature) => feature !== "stagedWrite") };
		});
		const request = vi.spyOn(connection, "request");
		const written = await env.writeFile("big.txt", large, withAbortSignal(controller.signal, context));
		expect(controller.signal.aborted).toBe(true);
		expect(written.ok).toBe(true);
		expect(request.mock.calls.some(([op]) => op === "writeChunk")).toBe(true);
		expect(request.mock.calls.some(([op]) => op === "stageChunk")).toBe(false);
		expect(Buffer.compare(readFileSync(join(env.cwd, "big.txt")), Buffer.from(large))).toBe(0);
	});

	it.skipIf(process.platform === "win32")(
		"reports a staged overwrite that commits after cancellation as successful",
		async () => {
			const { env, connection } = environment();
			const fifo = join(env.cwd, "pipe");
			const captured = join(env.cwd, "captured.bin");
			execFileSync("mkfifo", [fifo]);
			const large = new Uint8Array(600_000).fill(120);
			const controller = new AbortController();
			const sent = Promise.withResolvers<void>();
			const request = connection.request.bind(connection);
			vi.spyOn(connection, "request").mockImplementation((op, json, options) => {
				if (op === "commit") sent.resolve();
				return request(op, json, options);
			});
			const written = env.writeFile("pipe", large, withAbortSignal(controller.signal, context));
			await sent.promise;
			controller.abort();
			// The daemon publishes only once a reader drains the FIFO, after the one-second cancellation grace.
			await new Promise((done) => setTimeout(done, 1400));
			expect(await Promise.race([written, Promise.resolve("pending")])).toBe("pending");
			const reader = spawn("sh", ["-c", 'cat "$1" > "$2"', "sh", fifo, captured]);
			expect(await new Promise((resolve) => reader.on("close", resolve))).toBe(0);
			const result = await written;
			expect(result.ok ? "ok" : result.error.code).toBe("ok");
			expect(Buffer.compare(readFileSync(captured), Buffer.from(large))).toBe(0);
		},
		15_000,
	);

	it("refuses to commit an incomplete staged write and leaves the file as it was", async () => {
		const { env, connection } = environment();
		const file = join(env.cwd, "big.txt");
		writeFileSync(file, before);
		const opened = await connection.request(
			"write",
			{ path: file, append: false, stage: true, size: 10 },
			{ payload: new Uint8Array(5) },
		);
		const commit = connection.request("commit", { handle: opened.json.handle }, { session: opened.session });
		await expect(commit).rejects.toMatchObject({ code: "EINVAL" });
		expect(readFileSync(file, "utf8")).toBe(before);
	});

	it("pipes stdin through exec on modern daemons and fails cleanly on older daemons without execStdin", async () => {
		const { env } = environment();
		const out: string[] = [];
		const result = getOrThrow(
			await env.exec(
				[
					process.execPath,
					"-e",
					'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>process.stdout.write(d))',
				],
				{ stdin: "hello-remote-stdin\n", onOutput: (chunk) => out.push(chunk) },
				context,
			),
		);
		expect(result.exitCode).toBe(0);
		expect(out.join("")).toBe("hello-remote-stdin\n");

		// Real legacy daemon (old-daemon.ts) omitting hello.features fails cleanly on exec({ stdin }).
		const legacyConnection = new Connection({
			command: [process.execPath, join(import.meta.dirname, "old-daemon.ts")],
		});
		connections.push(legacyConnection);
		const legacy = new RemoteExecutionEnv({
			connection: legacyConnection,
			id: "pi-env:old-stdin",
			cwd: env.cwd,
			os: "linux",
			arch: "x64",
		});
		const oldRes = await legacy.exec([process.execPath, "-e", "process.exit(0)"], { stdin: "x" }, context);
		expect(oldRes.ok).toBe(false);
		if (!oldRes.ok) {
			expect(oldRes.error.message).toContain("does not support exec stdin");
		}
	});
});
