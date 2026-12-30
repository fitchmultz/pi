import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterEach, describe, expect, test, vi } from "vitest";
import { RpcClient } from "../src/modes/rpc/rpc-client.ts";

const tempDirs: string[] = [];

function writeChildScript(contents: string): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-rpc-client-exit-"));
	tempDirs.push(dir);
	const path = join(dir, "child.mjs");
	writeFileSync(path, contents);
	return path;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("RpcClient child process failures", () => {
	test.each(["exit code", "signal"])("stops without installing a timer after the child exits by %s", async (kind) => {
		const client = new RpcClient({
			cliPath: writeChildScript(`
process.stdin.once("data", () => {
	${kind === "signal" ? 'process.kill(process.pid, "SIGTERM");' : "process.exit(43);"}
});
process.stdin.resume();
`),
		});
		await client.start();
		await expect(client.getCommands()).rejects.toThrow(
			kind === "signal" ? /exited \(code=null signal=SIGTERM\)/ : /exited \(code=43 signal=null\)/,
		);
		vi.useFakeTimers();
		try {
			const stop = client.stop();
			const timers = vi.getTimerCount();
			await vi.runAllTimersAsync();
			await stop;
			expect(timers).toBe(0);
		} finally {
			vi.useRealTimers();
			await client.stop();
		}
	});

	test("releases the listener and timer when a prompt fails or is handled without a run", async () => {
		vi.useFakeTimers();
		try {
			const client = new RpcClient();
			const prompt = vi
				.spyOn(client, "prompt")
				.mockRejectedValueOnce(new Error("rejected"))
				.mockResolvedValueOnce("handled");
			await expect(client.promptAndWait("first")).rejects.toThrow("rejected");
			expect(vi.getTimerCount()).toBe(0);
			expect(client).toMatchObject({ eventListeners: [] });
			const handled = expect(client.promptAndWait("second")).resolves.toEqual([]);
			await vi.runAllTimersAsync();
			await handled;
			expect(prompt).toHaveBeenCalledTimes(2);
			expect(client).toMatchObject({ eventListeners: [] });
		} finally {
			vi.useRealTimers();
		}
	});

	test("rejects all event waiters when the child exits after prompt acceptance", async () => {
		const client = new RpcClient({
			cliPath: writeChildScript(`
process.stdin.once("data", chunk => {
	const { id } = JSON.parse(chunk);
	console.log(JSON.stringify({ type: "response", id, success: true, data: { disposition: "started" } }));
	process.exitCode = 44;
	process.stdin.destroy();
});
`),
		});
		await client.start();
		const waits = [client.waitForIdle(1500), client.collectEvents(1500), client.promptAndWait("go", undefined, 1500)];
		const results = await Promise.allSettled(waits);
		for (const result of results) {
			expect(result).toMatchObject({
				status: "rejected",
				reason: expect.objectContaining({ message: expect.stringContaining("exited (code=44") }),
			});
		}
		expect(client).toMatchObject({ eventListeners: [] });
	});

	test.skipIf(process.platform === "win32")(
		"rejects outstanding requests and waiters when stop escalates to SIGKILL",
		async () => {
			const client = new RpcClient({
				cliPath: writeChildScript(`
process.on("SIGTERM", () => {});
process.stdin.once("data", chunk => {
	const { id } = JSON.parse(chunk);
	console.log(JSON.stringify({ type: "response", id, success: true, data: { commands: [] } }));
});
process.stdin.resume();
`),
			});
			await client.start();
			await client.getCommands(); // The signal handler is installed.
			const waits = [client.waitForIdle(), client.collectEvents(), client.promptAndWait("go"), client.getCommands()];
			const results = Promise.allSettled(waits);
			await client.stop();
			const completed = await Promise.race([results, setImmediate()]);
			if (!completed) throw new Error("RPC waiters still pending after stop");
			for (const result of completed) expect(result.status).toBe("rejected");
			expect(client).toMatchObject({ eventListeners: [] });
		},
	);

	test("rejects an in-flight request when the child process exits", async () => {
		const client = new RpcClient({
			cliPath: writeChildScript(`
process.stdin.once("data", () => {
	process.exit(43);
});
process.stdin.resume();
`),
		});

		await client.start();

		await expect(client.getCommands()).rejects.toThrow(/Agent process exited \(code=43 signal=null\)/);
	});
});
