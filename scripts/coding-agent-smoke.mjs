import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { getLinuxLibc } from "../packages/tui/src/native-platform.ts";

export const codingAgentName = "@earendil-works/pi-coding-agent";
export const tuiPackageName = "@earendil-works/pi-tui";

// Relative path of the installed TUI platform prebuild on supported desktop hosts.
export function tuiPrebuildRelativePath(platform = process.platform, arch = process.arch) {
	if (platform === "darwin" && arch === "arm64") return "native/darwin/prebuilds/darwin-arm64/darwin-platform.node";
	if (platform === "linux" && !process.env.TERMUX_VERSION && (arch === "x64" || arch === "arm64")) {
		return `native/linux/prebuilds/linux-${arch}-${getLinuxLibc()}/linux-platform-x11.node`;
	}
	return undefined;
}

// Load the prebuild and check its public exports without reading or replacing the live clipboard.
export function tuiPrebuildSmokeLines(addonPath) {
	return [
		`const tuiAddonPath = ${JSON.stringify(addonPath)};`,
		`assert.ok(existsSync(tuiAddonPath), "Missing TUI native prebuild: " + tuiAddonPath);`,
		`const tuiNative = createRequire(import.meta.url)(tuiAddonPath);`,
		`assert.equal(typeof tuiNative.getText, "function");`,
		`assert.equal(typeof tuiNative.getImage, "function");`,
	];
}

// An abort rejects execFile before close. Don't remove the SDK entry or its HOME until the child is gone.
async function runInterruptible(runtime, commands, options, signal) {
	for (const { args, verify } of commands) {
		signal.throwIfAborted();
		const result = promisify(execFile)(runtime, args, { ...options, signal, killSignal: "SIGKILL" });
		const closed = new Promise((done) => result.child.once("close", done));
		try {
			const { stdout } = await result;
			verify?.(stdout);
		} finally {
			await closed;
			signal.throwIfAborted();
		}
	}
}

/**
 * @param {string} directory
 * @param {string} [runtime]
 * @param {{signal?: AbortSignal}} [options]
 */
export function smokeTestCodingAgent(directory, runtime = process.execPath, { signal } = {}) {
	const packageDir = join(directory, "node_modules", codingAgentName);
	const manifest = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
	const home = mkdtempSync(join(tmpdir(), "pi-coding-agent-smoke-home-"));
	const entry = join(directory, "coding-agent-smoke.mjs");
	const env = {
		PATH: process.env.PATH,
		HOME: home,
		USERPROFILE: home,
		APPDATA: home,
		LOCALAPPDATA: home,
		XDG_CONFIG_HOME: home,
		XDG_CACHE_HOME: home,
		PI_CODING_AGENT_DIR: join(home, ".pi", "agent"),
		PI_OFFLINE: "1",
	};
	if (process.platform === "android") {
		env.PREFIX = process.env.PREFIX;
		env.LD_PRELOAD = process.env.LD_PRELOAD;
	}
	for (const name of ["SystemRoot", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT"]) {
		if (process.env[name]) env[name] = process.env[name];
	}
	const tuiPrebuild = manifest.dependencies?.[tuiPackageName] ? tuiPrebuildRelativePath() : undefined;
	const tuiAddonPath = tuiPrebuild ? join(directory, "node_modules", tuiPackageName, tuiPrebuild) : undefined;
	const cleanup = () => {
		rmSync(entry, { force: true });
		rmSync(home, { recursive: true, force: true });
	};
	const success = () => console.log(`Coding-agent policy smoke tests passed (${runtime}).`);
	let pending;
	try {
		const lines = [
			`import assert from "node:assert/strict";`,
			`import { existsSync } from "node:fs";`,
			`import { createRequire } from "node:module";`,
			`import { createAgentSession, SessionManager, ModelRuntime } from ${JSON.stringify(codingAgentName)};`,
			`import * as sdk from ${JSON.stringify(`${codingAgentName}/sdk`)};`,
			`import * as headless from ${JSON.stringify(`${codingAgentName}/headless`)};`,
			`assert.equal(typeof createAgentSession, "function");`,
			`assert.equal(typeof SessionManager.inMemory, "function");`,
			`assert.equal(typeof ModelRuntime.create, "function");`,
			`assert.equal(typeof sdk.createAgentSession, "function");`,
			`assert.equal(typeof sdk.SessionManager.inMemory, "function");`,
			`assert.equal(typeof sdk.ModelRuntime.create, "function");`,
			`assert.equal(typeof headless.AgentSession, "function");`,
			`assert.equal(typeof headless.SessionManager.inMemory, "function");`,
			`assert.equal(typeof headless.ModelRuntime.create, "function");`,
			`assert.equal(typeof headless.createBackgroundCommandExtension, "function");`,
			...(tuiAddonPath ? tuiPrebuildSmokeLines(tuiAddonPath) : []),
		];
		writeFileSync(entry, `${lines.join("\n")}\n`);
		const options = { cwd: directory, encoding: "utf8", env, stdio: ["inherit", "pipe", "pipe"], timeout: 30_000 };
		const commands = [{ args: [entry] }];
		for (const cli of new Set([manifest.bin.pi, "dist/cli.js"])) {
			commands.push({
				args: [join(packageDir, cli), "--version"],
				verify(output) {
					if (output.trim() !== manifest.version) throw new Error(`Unexpected version from ${cli}: ${output}`);
				},
			});
		}
		if (signal) {
			pending = runInterruptible(runtime, commands, options, signal);
			return pending.finally(cleanup).then(success);
		}
		for (const { args, verify } of commands) {
			const output = execFileSync(runtime, args, options);
			verify?.(output);
		}
	} finally {
		if (!pending) cleanup();
	}
	success();
}
