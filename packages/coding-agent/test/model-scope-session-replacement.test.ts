import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { json } from "node:stream/consumers";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { ENV_AGENT_DIR } from "../src/config.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { RpcClient } from "../src/modes/rpc/rpc-client.ts";

const cliPath = resolve(__dirname, "../src/cli.ts");
// --import takes a module specifier, not a filesystem path.
const sourceResolverUrl = pathToFileURL(resolve(__dirname, "../src/experimental/source-resolver.ts")).href;
const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

/** Start RPC mode, replace the session once, and return everything the process wrote to stderr. */
async function runNewSessionOverRpc(agentDir: string, projectDir: string): Promise<string> {
	const child = spawn(process.execPath, ["--import", sourceResolverUrl, cliPath, "--mode", "rpc", "--no-session"], {
		cwd: projectDir,
		env: { ...process.env, [ENV_AGENT_DIR]: agentDir, PI_OFFLINE: "1" },
		stdio: ["pipe", "pipe", "pipe"],
	});
	let stdout = "";
	let stderr = "";
	child.stderr.on("data", (chunk) => {
		stderr += chunk.toString();
	});
	const exited = new Promise<void>((resolvePromise, reject) => {
		child.on("error", reject);
		child.on("close", () => resolvePromise());
	});
	await new Promise<void>((resolvePromise, reject) => {
		child.stdout.on("data", (chunk) => {
			stdout += chunk.toString();
			if (stdout.includes('"command":"new_session"')) resolvePromise();
		});
		child.on("close", () => reject(new Error(`RPC process exited early. stderr:\n${stderr}`)));
		child.stdin.write(`${JSON.stringify({ id: "1", type: "new_session" })}\n`);
	});
	child.stdin.end();
	await exited;
	return stderr;
}

it.each([
	{ args: ["--model", "launch/first:low"] },
	{ args: ["--provider", "launch", "--model", "first", "--thinking", "low", "--api-key", "launch-only"] },
])(
	"uses the branch selection after clone, resume and fork with $args",
	async ({ args }) => {
		const cwd = mkdtempSync(join(tmpdir(), "pi-model-replacement-"));
		tempDirs.push(cwd);
		const requests: { model: string; effort: string; launchKey: boolean }[] = [];
		const server = createServer(async (req, res) => {
			const { model, reasoning_effort: effort } = (await json(req)) as { model: string; reasoning_effort: string };
			requests.push({ model, effort, launchKey: req.headers.authorization === "Bearer launch-only" });
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.end('data: {"choices":[{"index":0,"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
		});
		await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
		const provider = (id: string) => ({
			baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
			api: "openai-completions",
			apiKey: "fixture",
			models: [{ id, reasoning: true }],
		});
		writeFileSync(
			join(cwd, "models.json"),
			JSON.stringify({ providers: { launch: provider("first"), selected: provider("second") } }),
		);
		const saved = SessionManager.create(cwd, join(cwd, "sessions"));
		saved.appendModelChange("selected", "second");
		saved.appendThinkingLevelChange("high");
		saved.appendMessage({ role: "user", content: "Original", timestamp: Date.now() });
		const file = saved.getSessionFile()!;
		const client = new RpcClient({
			cliPath,
			cwd,
			args: ["--session", file, "--models", "launch/first,selected/second", ...args],
			env: { [ENV_AGENT_DIR]: cwd, PI_OFFLINE: "1", NODE_OPTIONS: `--import=${sourceResolverUrl}` },
		});
		try {
			await client.start();
			await client.promptAndWait("Explicit launch");
			await client.setModel("selected", "second");
			await client.setThinkingLevel("high");
			await client.promptAndWait("Changed selection");
			const target = (await client.getForkMessages()).at(-1)!;
			await client.clone();
			await client.promptAndWait("Cloned");
			await client.newSession();
			await client.promptAndWait("New session");
			await client.switchSession(file);
			await client.promptAndWait("Resumed");
			expect(await client.cycleModel()).toMatchObject({ isScoped: true });
			await client.setThinkingLevel("low");
			await client.promptAndWait("Cycled");
			await client.fork(target.entryId);
			await client.promptAndWait("Forked before the cycle");

			const launch = { model: "first", effort: "low", launchKey: args.includes("--api-key") };
			const selected = { model: "second", effort: "high", launchKey: false };
			expect(requests).toEqual([launch, selected, selected, launch, selected, launch, selected]);
		} finally {
			await client.stop();
			server.close();
		}
	},
	30_000,
);

describe("model scope warnings on session replacement", () => {
	// #11264: the runtime factory runs again on /new, /resume and /fork. It printed the model scope warnings
	// with console.warn, which drew over the interactive TUI. They are now startup diagnostics, reported once.
	it("reports unmatched enabledModels patterns once at startup, not again on new_session", async () => {
		const tempRoot = mkdtempSync(join(tmpdir(), "pi-model-scope-replacement-"));
		tempDirs.push(tempRoot);
		const agentDir = join(tempRoot, "agent");
		const projectDir = join(tempRoot, "project");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(projectDir, { recursive: true });
		writeFileSync(
			join(agentDir, "models.json"),
			JSON.stringify({
				providers: {
					fake: {
						baseUrl: "http://127.0.0.1:9/v1",
						api: "openai-completions",
						apiKey: "test",
						models: [{ id: "fake-model" }],
					},
				},
			}),
		);
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({
				defaultProvider: "fake",
				defaultModel: "fake-model",
				enabledModels: ["fake/fake-model", "github-copilot/missing-model"],
			}),
		);

		const stderr = await runNewSessionOverRpc(agentDir, projectDir);

		expect(stderr.match(/No models match pattern "github-copilot\/missing-model"/g)).toHaveLength(1);
	}, 60_000);
});
