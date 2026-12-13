import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { ENV_AGENT_DIR } from "../src/config.ts";
import { RpcClient } from "../src/modes/rpc/rpc-client.ts";

it("rejects malformed set_persistent commands without changing the live session", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-rpc-persistent-"));
	const resolver = pathToFileURL(resolve(__dirname, "../src/experimental/source-resolver.ts")).href;
	const client = new RpcClient({
		cwd,
		cliPath: resolve(__dirname, "../src/cli.ts"),
		env: { [ENV_AGENT_DIR]: cwd, PI_OFFLINE: "1", NODE_OPTIONS: `--import=${resolver}` },
		model: "openai/gpt-6.3-astra",
		args: ["--no-session"],
	});
	try {
		await client.start();
		// Exercise a non-TypeScript caller's raw JSON: {"type":"set_persistent","enabled":"false"}.
		// @ts-expect-error A JSON string is not a boolean.
		await expect(client.setPersistent("false")).rejects.toThrow(/boolean/);
		expect((await client.getState()).persistent).toBe(false);
		await client.setPersistent(true);
		// @ts-expect-error Missing enabled must not turn persistent mode off.
		await expect(client.setPersistent()).rejects.toThrow(/boolean/);
		expect((await client.getState()).persistent).toBe(true);
		await client.setPersistent(false);
		expect((await client.getState()).persistent).toBe(false);
	} finally {
		await client.stop();
		rmSync(cwd, { recursive: true, force: true });
	}
}, 30000);
