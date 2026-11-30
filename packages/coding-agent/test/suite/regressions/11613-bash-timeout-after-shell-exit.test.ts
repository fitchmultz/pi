import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { createBashTool } from "../../../src/core/tools/bash.ts";
import { waitForChildProcess } from "../../../src/utils/child-process.ts";

/**
 * Regression test for https://github.com/earendil-works/pi/issues/11613
 *
 * The bash tool waits for stdout/stderr to close, not only for the shell to exit (#5303). A background
 * process that inherited those pipes and keeps writing keeps the tool waiting after the shell exited.
 * When the timeout then hit, the tool reported only "Command timed out", so the shell's real exit code
 * and the fact that it had already finished were lost. The tool now reports both.
 *
 * Unix only: on Windows the deadline cannot kill background processes once the shell pid is gone, so the
 * tool keeps waiting until their output pauses; this test would hang there.
 */
describe.skipIf(process.platform === "win32")("issue #11613 bash timeout after the shell exited", () => {
	const bashTool = createBashTool(tmpdir());

	async function runExpectingTimeout(command: string, timeout: number): Promise<string> {
		const result = await bashTool.execute("test-11613", { command, timeout });
		expect(result.isError).toBe(true);
		expect(result.structuredContent).toBeUndefined();
		return result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
	}

	it("reports the shell's exit code when background processes kept writing until the timeout", async () => {
		// One steady writer avoids shell-loop gaps triggering idle-pipe completion before the deadline.
		const writer = `${JSON.stringify(process.execPath)} -e 'setInterval(() => process.stdout.write("tick\\n"), 20)'`;
		const message = await runExpectingTimeout(`${writer} & sleep 0.2; echo boom >&2; exit 3`, 1);
		expect(message).toContain("boom");
		expect(message).toMatch(
			/Command timed out after 1 seconds\. The shell exited with code 3 after 0\.\d seconds, but background processes it started kept writing output until the timeout\.$/,
		);
	});

	it("keeps the plain timeout message when the shell was still running at the deadline", async () => {
		const message = await runExpectingTimeout("echo started; sleep 30", 0.3);
		expect(message).toMatch(/started\s+Command timed out after 0\.3 seconds$/);
	});

	it("polls buffered pipe bytes after a parent event-loop stall before declaring post-exit pipes idle", async () => {
		const child = spawn(
			"/bin/sh",
			[
				"-c",
				`${JSON.stringify(process.execPath)} -e 'setTimeout(() => { process.stdout.write("after-stall\\n"); process.exit(0); }, 40)' & exit 3`,
			],
			{ stdio: ["ignore", "pipe", "pipe"] },
		);
		let output = "";
		child.stdout.on("data", (chunk: Buffer) => {
			output += chunk.toString("utf8");
		});
		const waiting = waitForChildProcess(child);
		child.once("exit", () => {
			// Block the parent event loop past EXIT_STDIO_GRACE_MS (100ms) while the descendant writes to the OS pipe.
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
		});
		const code = await waiting;
		expect(code).toBe(3);
		expect(output).toBe("after-stall\n");
	});
});
