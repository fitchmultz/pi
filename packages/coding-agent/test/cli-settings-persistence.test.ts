import { execFileSync, spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, onTestFinished, vi } from "vitest";
import { CONFIG_DIR_NAME, ENV_AGENT_DIR } from "../src/config.ts";
import { hasTmux, parseJsonObject, quote } from "./restart-tui-fixture.ts";

const cliArgs = [
	"--import",
	new URL("../src/experimental/source-resolver.ts", import.meta.url).href,
	fileURLToPath(new URL("../src/cli.ts", import.meta.url)),
];
const canDenyWrites = process.platform !== "win32" && process.getuid?.() !== 0;

function fixture() {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-saves-")));
	const home = join(root, "home");
	const cwd = join(root, "work");
	const agentDir = join(home, CONFIG_DIR_NAME, "agent");
	const projectDir = join(cwd, CONFIG_DIR_NAME);
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(cwd);
	onTestFinished(() => {
		chmodSync(agentDir, 0o700);
		if (existsSync(projectDir)) {
			chmodSync(projectDir, 0o700);
		}
		rmSync(root, { recursive: true, force: true });
	});
	return {
		root,
		cwd,
		agentDir,
		projectDir,
		env: {
			PATH: process.env.PATH,
			HOME: home,
			TMPDIR: root,
			PI_OFFLINE: "1",
			PI_INTERCOM_RUNTIME_DIR: join(root, "intercom"),
			NODE_DISABLE_COMPILE_CACHE: "1",
		},
	};
}

it("reports a settings load error once without treating it as a failed save", () => {
	const { cwd, agentDir, env } = fixture();
	const settings = join(agentDir, "settings.json");
	writeFileSync(settings, "{");
	const result = spawnSync(process.execPath, [...cliArgs, "--help"], {
		cwd,
		env: { ...env, [ENV_AGENT_DIR]: agentDir },
		encoding: "utf8",
		timeout: 10_000,
	});
	expect(result.error).toBeUndefined();
	expect(result.status).toBe(0);
	expect(result.stderr.split(`Invalid settings file ${settings}`).length).toBe(2);
	expect(result.stderr).not.toContain("Could not save settings file");
});

// #1036: a command must not report success after failing to save its package declaration.
it.skipIf(!canDenyWrites).each([
	{ command: "install", local: false },
	{ command: "remove", local: false },
	{ command: "install", local: true },
	{ command: "remove", local: true },
] as const)("reports failed $command persistence (local: $local)", ({ command, local }) => {
	const { root, cwd, agentDir, projectDir, env } = fixture();
	const source = join(root, "package");
	mkdirSync(source);
	mkdirSync(projectDir);
	const dir = local ? projectDir : agentDir;
	const settings = join(dir, "settings.json");
	const otherSettings = join(local ? agentDir : projectDir, "settings.json");
	const declaration = relative(dir, source);
	const packages = command === "install" ? [] : [declaration];
	const before = JSON.stringify({ quietStartup: true, packages });
	writeFileSync(settings, before);
	writeFileSync(otherSettings, "{}");
	const run = () =>
		spawnSync(process.execPath, [...cliArgs, command, source, ...(local ? ["-l", "--approve"] : [])], {
			cwd,
			env: { ...env, [ENV_AGENT_DIR]: agentDir },
			encoding: "utf8",
			timeout: 10_000,
		});

	chmodSync(dir, 0o500);
	const failed = run();
	expect(failed.error).toBeUndefined();
	expect(failed.status).toBe(1);
	expect(failed.stdout).not.toMatch(/^(Installed|Removed) /m);
	expect(failed.stderr).toContain(`Could not save settings file ${settings}`);
	expect(failed.stderr.match(/Could not save settings file/g)).toHaveLength(1);
	expect(failed.stderr).not.toContain("Invalid settings");
	expect(readFileSync(settings, "utf8")).toBe(before);

	chmodSync(dir, 0o700);
	const retried = run();
	expect(retried.error).toBeUndefined();
	expect(retried.status).toBe(0);
	expect(retried.stdout).toContain(`${command === "install" ? "Installed" : "Removed"} ${source}`);
	expect(JSON.parse(readFileSync(settings, "utf8"))).toEqual({
		quietStartup: true,
		packages: command === "install" ? [declaration] : [],
	});
	expect(readFileSync(otherSettings, "utf8")).toBe("{}");
});

// #1036: the startup selector can finish before a different settings manager owns the session.
it.skipIf(!canDenyWrites || !hasTmux).each([
	{ useTheme: false, writable: false },
	{ useTheme: true, writable: false },
	{ useTheme: true, writable: true },
])(
	"first-time setup reports the real save outcome ($useTheme, $writable)",
	async ({ useTheme, writable }) => {
		const { root, cwd, agentDir, env } = fixture();
		const socket = join(root, "tmux");
		const tmux = (...args: string[]) =>
			execFileSync("tmux", ["-S", socket, ...args], { env, encoding: "utf8", timeout: 5_000 });
		const settings = join(agentDir, "settings.json");
		// Avoid unrelated auth initialization after the directory becomes read-only.
		writeFileSync(join(agentDir, "auth.json"), "{}");
		const command = [
			"env",
			"PI_EXPERIMENTAL=1",
			process.execPath,
			...cliArgs,
			"--no-session",
			"--no-extensions",
			...(useTheme ? ["--use-theme", "light"] : []),
		]
			.map(quote)
			.join(" ");
		const pane = "first-time:0.0";
		try {
			tmux(
				"-f",
				"/dev/null",
				"new-session",
				"-d",
				"-s",
				"first-time",
				"-x",
				"220",
				"-y",
				"40",
				"-c",
				cwd,
				`${command}; echo "pi exited: $?"; read end`,
			);
			const screen = () => tmux("capture-pane", "-p", "-S", "-", "-t", pane);
			await vi.waitFor(() => expect(screen()).toContain("Opt-in to anonymous usage data sharing?"), {
				timeout: 5000,
			});
			if (!writable) {
				chmodSync(agentDir, 0o500);
			}
			tmux("send-keys", "-t", pane, ...(writable ? ["Down", "Enter"] : ["Enter"]));
			await vi.waitFor(() => expect(screen()).toContain("No models available"), { timeout: 5000 });
			const output = screen();
			expect(output).not.toContain("Invalid settings file");
			expect(output.match(/Could not save settings file/g) ?? []).toHaveLength(writable ? 0 : 1);
			expect(output.includes(`Could not save settings file ${settings}`)).toBe(!writable);
			const savedSettings = existsSync(settings) ? parseJsonObject(readFileSync(settings, "utf8")) : undefined;
			expect(savedSettings !== undefined).toBe(writable);
			const { enableAnalytics } = savedSettings ?? {};
			expect(enableAnalytics).toBe(writable ? false : undefined);
			tmux("send-keys", "-t", pane, "C-d");
			await vi.waitFor(() => expect(screen()).toContain("pi exited:"), { timeout: 5000 });
		} finally {
			spawnSync("tmux", ["-S", socket, "kill-session", "-t", "=first-time"], {
				env,
				stdio: "ignore",
				timeout: 5000,
			});
		}
	},
	15_000,
);
