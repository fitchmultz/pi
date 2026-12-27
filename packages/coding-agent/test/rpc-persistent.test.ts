import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { ENV_AGENT_DIR } from "../src/config.ts";
import { attachJsonlLineReader, serializeJsonLine } from "../src/modes/rpc/jsonl.ts";

it("rejects malformed set_persistent commands without changing the live session", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-rpc-persistent-"));
	const resolver = pathToFileURL(resolve(__dirname, "../src/experimental/source-resolver.ts")).href;
	const child = spawn(
		process.execPath,
		[resolve(__dirname, "../src/cli.ts"), "--mode", "rpc", "--model", "openai/gpt-6.3-astra", "--no-session"],
		{
			cwd,
			env: { ...process.env, [ENV_AGENT_DIR]: cwd, PI_OFFLINE: "1", NODE_OPTIONS: `--import=${resolver}` },
			stdio: ["pipe", "pipe", "pipe"],
		},
	);
	let stderr = "";
	child.stderr.on("data", (chunk: Buffer) => {
		stderr += chunk.toString("utf8");
	});
	let nextId = 0;
	const pending = new Map<string, (response: Record<string, unknown>) => void>();
	const stopReading = attachJsonlLineReader(child.stdout, (line) => {
		let data: unknown;
		try {
			data = JSON.parse(line);
		} catch {
			return;
		}
		if (data !== null && typeof data === "object" && "type" in data && data.type === "response" && "id" in data) {
			const id = typeof data.id === "string" ? data.id : undefined;
			const resolverFn = id !== undefined ? pending.get(id) : undefined;
			if (id !== undefined && resolverFn) {
				pending.delete(id);
				resolverFn(data);
			}
		}
	});
	const sendRaw = (command: Record<string, unknown>) =>
		new Promise<Record<string, unknown>>((resolveResponse, rejectResponse) => {
			const id = `req_${++nextId}`;
			const timeout = setTimeout(() => {
				pending.delete(id);
				rejectResponse(new Error(`Timeout waiting for ${String(command.type)}. Stderr: ${stderr}`));
			}, 20000);
			pending.set(id, (response) => {
				clearTimeout(timeout);
				resolveResponse(response);
			});
			child.stdin.write(serializeJsonLine({ ...command, id }));
		});
	try {
		// Exercise a non-TypeScript caller's raw JSON: {"type":"set_persistent","enabled":"false"}.
		const invalidType = await sendRaw({ type: "set_persistent", enabled: "false" });
		expect(invalidType.success).toBe(false);
		expect(invalidType.error).toMatch(/boolean/);
		expect(await sendRaw({ type: "get_state" })).toMatchObject({ success: true, data: { persistent: false } });
		expect(await sendRaw({ type: "set_persistent", enabled: true })).toMatchObject({ success: true });
		// Missing enabled must not turn persistent mode off.
		const missingEnabled = await sendRaw({ type: "set_persistent" });
		expect(missingEnabled.success).toBe(false);
		expect(missingEnabled.error).toMatch(/boolean/);
		expect(await sendRaw({ type: "get_state" })).toMatchObject({ success: true, data: { persistent: true } });
		expect(await sendRaw({ type: "set_persistent", enabled: false })).toMatchObject({ success: true });
		expect(await sendRaw({ type: "get_state" })).toMatchObject({ success: true, data: { persistent: false } });
	} finally {
		stopReading();
		child.stdin.end();
		await new Promise<void>((resolveExit) => {
			if (child.exitCode !== null || child.signalCode !== null) {
				resolveExit();
				return;
			}
			const killTimer = setTimeout(() => {
				child.kill("SIGKILL");
			}, 2000);
			child.once("exit", () => {
				clearTimeout(killTimer);
				resolveExit();
			});
		});
		rmSync(cwd, { recursive: true, force: true });
	}
}, 30000);
