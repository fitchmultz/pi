import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, test } from "vitest";
import { runClipboardCommand } from "../src/utils/clipboard-command.ts";

describe("clipboard commands", () => {
	test("preserves binary output and distinguishes empty success from failure", async () => {
		expect(
			await runClipboardCommand(process.execPath, ["-e", "process.stdout.write(Buffer.from([0, 255, 10]))"]),
		).toEqual(Buffer.from([0, 255, 10]));
		expect(await runClipboardCommand(process.execPath, ["-e", ""])).toEqual(Buffer.alloc(0));
		expect(await runClipboardCommand(process.execPath, ["-e", "process.exit(1)"])).toBeUndefined();
		expect(await runClipboardCommand("pi-clipboard-command-does-not-exist", [])).toBeUndefined();
	});
	test("sends Unicode input to clipboard writers", async () => {
		const script =
			"let text = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', c => text += c); process.stdin.on('end', () => process.exit(text === 'café 日本語' ? 0 : 1));";
		expect(await runClipboardCommand(process.execPath, ["-e", script], { input: "café 日本語" })).toEqual(
			Buffer.alloc(0),
		);
	});
	test("times out without blocking the event loop", async () => {
		let ticks = 0;
		const timer = setInterval(() => ticks++, 10);
		try {
			expect(
				await runClipboardCommand(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { timeoutMs: 200 }),
			).toBeUndefined();
			expect(ticks).toBeGreaterThan(5);
		} finally {
			clearInterval(timer);
		}
	});
	// #11179: clipboard daemons must not share pi's process group, or Ctrl+Z suspend stops them.
	test.skipIf(process.platform === "win32")("runs commands outside pi's process group", async () => {
		const childPgid = (await runClipboardCommand("sh", ["-c", "ps -o pgid= -p $$"]))?.toString("utf8").trim();
		const ownPgid = (await runClipboardCommand("ps", ["-o", "pgid=", "-p", String(process.pid)]))
			?.toString("utf8")
			.trim();
		expect(childPgid).toMatch(/^\d+$/);
		expect(ownPgid).toMatch(/^\d+$/);
		expect(childPgid).not.toBe(ownPgid);
	});
	// #11592: WSL cannot start Windows executables from a cwd whose UNC path exceeds MAX_PATH.
	test("runs commands from the filesystem root", async () => {
		const cwd = await runClipboardCommand(process.execPath, ["-e", "process.stdout.write(process.cwd())"]);
		expect(cwd?.toString("utf8")).toBe(resolve("/"));
	});
	test("rejects output above the buffer limit", async () => {
		expect(
			await runClipboardCommand(process.execPath, ["-e", "process.stdout.write(Buffer.alloc(1024))"], {
				maxBufferBytes: 16,
			}),
		).toBeUndefined();
	});
	test.skipIf(process.platform === "win32")("kills detached process group descendants on abort", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-clipboard-pgid-"));
		const pidFile = join(dir, "descendant.pid");
		let descendantPid: number | undefined;
		try {
			const result = await runClipboardCommand(
				"sh",
				["-c", 'sleep 30 & printf "%s" "$!" > "$1"; wait', "_", pidFile],
				{
					timeoutMs: 300,
				},
			);
			expect(result).toBeUndefined();
			expect(existsSync(pidFile)).toBe(true);
			descendantPid = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10);
			expect(Number.isInteger(descendantPid) && descendantPid > 0).toBe(true);

			const deadline = Date.now() + 2000;
			let alive = true;
			while (Date.now() < deadline) {
				try {
					process.kill(descendantPid, 0);
				} catch {
					alive = false;
					break;
				}
				await delay(20);
			}
			expect(alive).toBe(false);
		} finally {
			if (descendantPid !== undefined && Number.isInteger(descendantPid) && descendantPid > 0) {
				try {
					process.kill(descendantPid, "SIGKILL");
				} catch {
					// Already exited.
				}
			}
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
