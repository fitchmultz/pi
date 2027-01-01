import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { Connection, RemoteError } from "../src/connection.ts";
import { RemoteInput } from "../src/input.ts";
import { openProcess } from "../src/process.ts";
import { attachTerminal, closeTerminal, openTerminal } from "../src/terminal.ts";
import { daemon } from "./daemon.ts";

const windows = process.platform === "win32";
const chunk = Buffer.alloc(1024 * 1024, "a");

async function fixture(run: (connection: Connection, cwd: string) => Promise<void>): Promise<void> {
	// Kept terminal Unix sockets on macOS require a short TMPDIR.
	const cwd = mkdtempSync(windows ? join(tmpdir(), "pi-input-") : "/tmp/pei-");
	const command = [process.execPath, join(import.meta.dirname, "with-tmpdir.ts"), cwd, daemon];
	const connection = new Connection({ command });
	try {
		await run(connection, cwd);
	} finally {
		await connection.close();
		rmSync(cwd, { recursive: true, force: true });
	}
}

const node = (script: string) => [process.execPath, "-e", script];

it("keeps coalesced replies in order around writes, a rejected write, and EOF", async () => {
	const frames: string[] = [];
	const input = new RemoteInput(async (bytes) => {
		const value = Buffer.from(bytes).toString();
		if (value === "rejected") {
			throw new RemoteError({ code: "EAGAIN", message: "previous input still pending" });
		}
		frames.push(value);
	});
	const reply = Buffer.from("reply,");
	for (let count = 0; count < 1000; count++) {
		input.reply(reply);
	}
	reply.fill(0);
	const rejected = input.write("rejected");
	input.reply(Buffer.from("background"));
	const next = input.write("next");
	input.reply(Buffer.from("answer"));
	const eof = input.close(async () => {
		frames.push("eof");
	});
	await expect(rejected).rejects.toMatchObject({ code: "EAGAIN" });
	await next;
	await eof;
	expect(frames).toEqual(["reply,".repeat(1000), "background", "next", "answer", "eof"]);
});

it("stops sending queued and future automatic replies after a closed terminal refuses input", async () => {
	const blocked = Promise.withResolvers<undefined>();
	const frames: string[] = [];
	const input = new RemoteInput(async (bytes) => {
		const value = Buffer.from(bytes).toString();
		frames.push(value);
		if (value === "first") {
			await blocked.promise;
		}
	});
	input.reply(Buffer.from("first"));
	await Promise.resolve();
	for (let count = 0; count < 1000; count++) {
		input.reply(Buffer.from("queued"));
	}
	blocked.reject(new RemoteError({ code: "EBADF", message: "the terminal has ended" }));
	await input.write("tracked write");
	input.reply(Buffer.from("later"));
	await input.close(() => Promise.resolve());
	expect(frames).toEqual(["first", "tracked write"]);
});

// #1035: The write error can arrive before the terminal's exit and final output.
it.each([
	new RemoteError({ code: "EBADF", message: "the terminal has ended" }),
	new RemoteError({ code: "unknown", message: "pi-env connection lost", lost: true }),
])("stops automatic replies when an ordinary write fails with $message", async (failure) => {
	const blocked = Promise.withResolvers<undefined>();
	const frames: string[] = [];
	const input = new RemoteInput(async (bytes) => {
		const value = Buffer.from(bytes).toString();
		frames.push(value);
		if (value === "first") {
			await blocked.promise;
		}
	});
	const writing = input.write("first");
	input.reply(Buffer.from("queued"));
	blocked.reject(failure);
	await expect(writing).rejects.toBe(failure);
	input.reply(Buffer.from("later"));
	await input.write("tracked write");
	expect(frames).toEqual(["first", "tracked write"]);
});

it("process input waits for the pipe, not the daemon, and EOF follows every byte", async () => {
	await fixture(async (connection, cwd) => {
		const gate = join(cwd, "read");
		const ready = Promise.withResolvers<undefined>();
		let output = "";
		const program = await openProcess(connection, {
			cwd,
			argv: node(`
				const gate = ${JSON.stringify(gate)};
				const fs = require("node:fs");
				const hash = require("node:crypto").createHash("sha256");
				process.stdout.write("ready\\n");
				const timer = setInterval(() => {
					if (!fs.existsSync(gate)) return;
					clearInterval(timer);
					process.stdin.on("data", b => hash.update(b));
					process.stdin.on("end", () => process.stdout.write(hash.digest("hex")));
				}, 10);
			`),
			onStdout: (bytes) => {
				output += Buffer.from(bytes).toString();
				if (output.includes("ready")) {
					ready.resolve(undefined);
				}
			},
		});
		await ready.promise;
		let done = false;
		const reusable = Buffer.alloc(chunk.length + 17, "a");
		const first = program.write(reusable).then(() => {
			done = true;
			return done;
		});
		reusable.fill("z");
		const second = program.write("next🙂");
		const closed = program.closeStdin();
		await expect(connection.request("lstat", { path: cwd })).resolves.toBeDefined();
		expect(done).toBe(false);
		// Another stream's writer, not just the frame reader, continues independently.
		const echo = await openProcess(connection, {
			cwd,
			argv: node("process.stdin.resume()"),
			onStdout: () => {},
		});
		await echo.write("independent");
		await echo.closeStdin();
		await expect(echo.exited).resolves.toBe(0);
		expect(done).toBe(false);
		writeFileSync(gate, "");
		await Promise.all([first, second, closed]);
		await expect(program.exited).resolves.toBe(0);
		expect(output).toBe(
			`ready\n${createHash("sha256").update("a".repeat(reusable.length)).update("next🙂").digest("hex")}`,
		);
	});
});

it.each([false, true])("rejects input beyond credit without holding up cancellation (kill: %s)", async (kill) => {
	await fixture(async (connection, cwd) => {
		let target = 0;
		let session = 0;
		const started = Promise.withResolvers<undefined>();
		const abort = new AbortController();
		const exited = connection.request(
			"process",
			{ cwd, argv: node("setInterval(() => {}, 1000)"), inputAck: true },
			{
				signal: abort.signal,
				onStart: (id, owner) => {
					target = id;
					session = owner;
				},
				onEvent: (event) => {
					if (event.kind === "started") {
						started.resolve(undefined);
					}
				},
			},
		);
		void exited.catch(() => {});
		await started.promise;
		await expect(
			connection.request("processWrite", { target }, { payload: Buffer.alloc(chunk.length + 1) }),
		).rejects.toMatchObject({ code: "EINVAL" });
		const pending = connection.request("processWrite", { target }, { payload: chunk });
		void pending.catch(() => {});
		await expect(connection.request("processWrite", { target }, { payload: chunk })).rejects.toMatchObject({
			code: "EAGAIN",
		});
		if (kill) {
			connection.kill(target, session);
		} else {
			abort.abort();
		}
		await expect(pending).rejects.toMatchObject({ code: "EBADF" });
		const result = await exited.then(
			({ json }) => json.exitCode,
			(error: unknown) => {
				if (error instanceof RemoteError) {
					return error.code;
				}
				throw error;
			},
		);
		const killedCode = windows ? 1 : 137;
		expect(result).toBe(kill ? killedCode : "aborted");
	});
});

it("keeps enqueue replies for an older wire client", async () => {
	await fixture(async (connection, cwd) => {
		let target = 0;
		const started = Promise.withResolvers<undefined>();
		const abort = new AbortController();
		const exited = connection.request(
			"process",
			{ cwd, argv: node("setInterval(() => {}, 1000)") },
			{
				signal: abort.signal,
				onStart: (id) => {
					target = id;
				},
				onEvent: (event) => {
					if (event.kind === "started") {
						started.resolve(undefined);
					}
				},
			},
		);
		void exited.catch(() => {});
		await started.promise;
		await Promise.all([
			connection.request("processWrite", { target }, { payload: chunk }),
			connection.request("processWrite", { target }, { payload: chunk }),
			connection.request("processCloseStdin", { target }),
		]);
		abort.abort();
		await expect(exited).rejects.toMatchObject({ code: "aborted" });
	});
});

it.skipIf(windows).each([false, true])("terminal completion reaches the PTY (kept: %s)", async (kept) => {
	await fixture(async (connection, cwd) => {
		const scope = "input";
		const gate = join(cwd, "read");
		const ready = Promise.withResolvers<undefined>();
		let output = "";
		const terminal = await openTerminal(connection, {
			cwd,
			cols: 80,
			rows: 24,
			...(kept ? { keep: { scope } } : {}),
			argv: node(`
				const gate = ${JSON.stringify(gate)};
				const fs = require("node:fs");
				const hash = require("node:crypto").createHash("sha256");
				process.stdin.setRawMode(true);
				process.stdout.write("ready\\n");
				const timer = setInterval(() => {
					if (!fs.existsSync(gate)) return;
					clearInterval(timer);
					let length = 0;
					process.stdin.on("data", b => {
						hash.update(b);
						length += b.length;
						if (length === ${chunk.length} + 4) {
							process.stdin.pause();
							process.stdout.write(hash.digest("hex"), () => process.exit());
						}
					});
				}, 10);
			`),
			onData: (bytes) => {
				output += Buffer.from(bytes).toString();
				if (output.includes("ready")) {
					ready.resolve(undefined);
				}
			},
		});
		try {
			await ready.promise;
			let done = false;
			const writing = terminal.write(chunk).then(() => {
				done = true;
				return done;
			});
			const next = terminal.write("next");
			terminal.resize(100, 30);
			await expect(terminal.foreground()).resolves.toEqual({ kind: "program" });
			await expect(connection.request("lstat", { path: cwd })).resolves.toBeDefined();
			expect(done).toBe(false);
			writeFileSync(gate, "");
			await Promise.all([writing, next]);
			await expect(terminal.exited).resolves.toBe(0);
			expect(output).toContain(createHash("sha256").update(chunk).update("next").digest("hex"));
		} finally {
			if (terminal.kept !== undefined) {
				await closeTerminal(connection, scope, terminal.kept);
			}
		}
	});
});

it.skipIf(windows)(
	"detaching a blocked kept attachment rejects its write and keeps the terminal reattachable",
	async () => {
		await fixture(async (connection, cwd) => {
			const ready = Promise.withResolvers<undefined>();
			const terminal = await openTerminal(connection, {
				cwd,
				cols: 80,
				rows: 24,
				keep: { scope: "input" },
				argv: node("process.stdin.setRawMode(true); process.stdout.write('ready'); setInterval(() => {}, 1000)"),
				onData: () => ready.resolve(undefined),
			});
			const id = terminal.kept;
			if (id === undefined) {
				throw new Error("expected a kept terminal");
			}
			try {
				await ready.promise;
				const writing = terminal.write(chunk);
				await terminal.foreground();
				terminal.detach();
				await expect(writing).rejects.toMatchObject({ code: "EBADF" });
				await expect(terminal.exited).rejects.toMatchObject({ code: "aborted" });
				const again = await attachTerminal(connection, { id, scope: "input", onData: () => {} });
				expect(again.pid).toBe(terminal.pid);
				await expect(again.foreground()).resolves.toEqual({ kind: "program" });
			} finally {
				await closeTerminal(connection, "input", id);
			}
		});
	},
);
