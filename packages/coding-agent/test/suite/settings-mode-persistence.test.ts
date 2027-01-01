import { ok as assert } from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, onTestFinished, vi } from "vitest";
import { VirtualTerminal } from "../../../tui/test/virtual-terminal.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { requireSettingsWrites, SettingsPersistenceError } from "../../src/core/settings-diagnostics.ts";
import { initTheme } from "../../src/core/theme/theme.ts";
import { InteractiveMode } from "../../src/modes/interactive/interactive-mode.ts";
import { runPrintMode } from "../../src/modes/print-mode.ts";
import { RpcClient } from "../../src/modes/rpc/rpc-client.ts";
import { createRuntimeForTest } from "./agent-session-runtime.test-support.ts";

// PIF-492: fail a real file write, then make the disk settings readable before the extension reloads.
it.each(["text", "json"] as const)(
	"reports a discarded settings edit during print %s extension reload",
	async (mode) => {
		const starts: string[] = [];
		const { runtime, tempDir } = await createRuntimeForTest(
			(pi) => {
				pi.on("session_start", ({ reason }) => {
					starts.push(reason);
				});
				pi.registerCommand("reload-probe", {
					handler: async (_args, ctx) => {
						const settingsPath = join(tempDir, "settings.json");
						writeFileSync(settingsPath, "{invalid");
						runtime.session.setSteeringMode("all");
						await runtime.session.settingsManager.flush();
						writeFileSync(settingsPath, '{"steeringMode":"one-at-a-time"}');
						await ctx.reload();
					},
				});
			},
			{ inMemory: true },
		);
		const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
		const stdout = vi
			.spyOn(process.stdout, "write")
			.mockImplementation((_chunk, encodingOrCallback?: BufferEncoding | (() => void), callback?) => {
				if (typeof encodingOrCallback === "function") {
					encodingOrCallback();
				} else {
					callback?.();
				}
				return true;
			});

		await expect(runPrintMode(runtime, { mode, initialMessage: "/reload-probe" })).resolves.toBe(0);
		expect(starts).toContain("reload");
		expect(runtime.session.steeringMode).toBe("one-at-a-time");
		const output = stdout.mock.calls.map(([chunk]) => String(chunk)).join("");
		expect(output.startsWith('{"type":"session"')).toBe(mode === "json");
		expect(output).not.toContain("Could not save");
		expect(stderr.mock.calls.filter(([line]) => String(line).includes("Could not save settings file"))).toEqual([
			[expect.stringContaining(`Could not save settings file ${join(tempDir, "settings.json")}`)],
		]);
	},
);

it("PIF-492 reports a discarded settings edit on RPC stderr without interrupting extension reload", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-rpc-settings-"));
	onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
	const settingsPath = join(cwd, "settings.json");
	const extensionPath = join(cwd, "reload.mjs");
	writeFileSync(settingsPath, '{"steeringMode":"one-at-a-time"}');
	writeFileSync(
		extensionPath,
		`export default function(pi) {
			pi.on("session_start", ({reason}) => pi.appendEntry("reload-probe", reason));
			pi.registerCommand("reload-probe", { handler: async (_args, ctx) => { await ctx.reload(); } });
		}`,
	);
	const client = new RpcClient({
		cliPath: fileURLToPath(new URL("../../src/cli.ts", import.meta.url)),
		cwd,
		args: ["--agent-dir", cwd, "--offline", "--no-session", "--no-extensions", "-e", extensionPath],
		env: { NODE_OPTIONS: `--import=${new URL("../../src/experimental/source-resolver.ts", import.meta.url).href}` },
	});
	try {
		await client.start();
		await client.getState();
		writeFileSync(settingsPath, "{invalid");
		await client.setSteeringMode("all");
		expect((await client.getState()).steeringMode).toBe("all");
		expect(readFileSync(settingsPath, "utf8")).toBe("{invalid");
		writeFileSync(settingsPath, '{"steeringMode":"one-at-a-time"}');

		expect(await client.prompt("/reload-probe")).toBe("handled");
		expect((await client.getState()).steeringMode).toBe("one-at-a-time");
		expect((await client.getEntries()).entries).toContainEqual(
			expect.objectContaining({ customType: "reload-probe", data: "reload" }),
		);
		expect(
			client
				.getStderr()
				.split("\n")
				.filter((line) => line.includes("Could not save settings file")),
		).toEqual([expect.stringContaining(`Could not save settings file ${settingsPath}`)]);
	} finally {
		await client.stop();
	}
});

async function selectMissingCwdAction(
	terminal: VirtualTerminal,
	action: "resume" | "import",
	choice: "fork" | "continue",
	beforeChoice?: () => void,
) {
	if (action === "import") {
		await vi.waitUntil(async () =>
			(await terminal.flushAndGetViewport()).some((line) => line.includes("Replace current session")),
		);
		terminal.sendInput("\r");
	}
	await vi.waitUntil(async () => (await terminal.flushAndGetViewport()).some((line) => line.includes("Fork")));
	beforeChoice?.();
	if (choice === "fork") {
		terminal.sendInput("\x1b[B");
	}
	terminal.sendInput("\r");
}

async function expectSettingsWriteWarnings(terminal: VirtualTerminal, expected: number) {
	if (expected > 0) {
		await vi.waitUntil(async () =>
			(await terminal.flushAndGetViewport()).some((line) => line.includes("Could not save settings file")),
		);
	}
	const viewport = (await terminal.flushAndGetViewport()).join("\n");
	expect(viewport.match(/Could not save settings file/g) ?? []).toHaveLength(expected);
}

it.each([
	["resume", "fork", "before choice"],
	["resume", "fork", "before switch"],
	["resume", "fork", "after adoption"],
	["import", "fork", "before switch"],
	["resume", "continue", "before switch"],
	["import", "continue", "before switch"],
	["resume", "continue", "after adoption"],
] as const)(
	"PIF-492 %s %s preserves the correct journals when settings cannot be saved %s",
	async (action, choice, failurePoint) => {
		const switchTargets: string[] = [];
		let handoffPath: string | undefined;
		const { runtime, tempDir } = await createRuntimeForTest(
			(pi) => {
				pi.on("session_before_switch", ({ targetSessionFile }) => {
					if (targetSessionFile === undefined) {
						return;
					}
					switchTargets.push(targetSessionFile);
					if (switchTargets.length === 2 && failurePoint === "before switch") {
						failSettingsWrite();
					}
				});
			},
			{ sessionDir: "sessions" },
		);
		const originalSession = runtime.session;
		const originalPath = originalSession.sessionFile;
		const source = SessionManager.create(join(tempDir, "deleted"), join(tempDir, "external"), { agentDir: tempDir });
		source.appendMessage({ role: "user", content: "Original content", timestamp: 1 });
		const sourcePath = source.getSessionFile();
		assert(originalPath !== undefined, "Expected a persisted outgoing session");
		assert(sourcePath !== undefined, "Expected a persisted source session");
		const createFork = vi.spyOn(SessionManager, "forkFrom");
		const sourceJournal = readFileSync(sourcePath, "utf8");
		const settingsPath = join(tempDir, "settings.json");
		const settings: { backup?: string } = {};
		const failSettingsWrite = () => {
			settings.backup = readFileSync(settingsPath, "utf8");
			rmSync(settingsPath);
			mkdirSync(settingsPath);
			runtime.session.settingsManager.setShowImages(false);
		};
		const journals = () =>
			readdirSync(originalSession.sessionManager.getSessionDir()).filter((file) => file.endsWith(".jsonl"));

		initTheme("dark", false);
		const terminal = new VirtualTerminal(240, 40);
		const mode = new InteractiveMode(runtime, { terminal, tuiMode: "fullscreen" });
		onTestFinished(() => mode.stop());
		await mode.init();
		await originalSession.prompt("Keep this conversation");
		const originalJournal = readFileSync(originalPath, "utf8");
		originalSession.settingsManager.setShowImages(true);
		await requireSettingsWrites(originalSession.settingsManager);

		const ctx = originalSession.extensionRunner.createCommandContext();
		const adopted = failurePoint === "after adoption";
		const switching = (
			action === "resume"
				? ctx.switchSession(sourcePath, {
						withSession: async (replacement) => {
							handoffPath = replacement.sessionManager.getSessionFile();
							failSettingsWrite();
							await requireSettingsWrites(runtime.session.settingsManager);
						},
					})
				: Promise.resolve(ctx.ui.runSlashCommand?.(`/import ${sourcePath}`))
		).then(
			(result) => ({ kind: "result" as const, result }),
			(error: unknown) => ({ kind: "error" as const, error }),
		);
		try {
			const blockedAtChoice = failurePoint === "before choice";
			await selectMissingCwdAction(terminal, action, choice, blockedAtChoice ? failSettingsWrite : undefined);
			const outcome = await switching;
			const resumedInPlace = adopted && choice === "continue";
			const retainedSource = readFileSync(sourcePath, "utf8");
			expect(resumedInPlace ? retainedSource.slice(0, sourceJournal.length) : retainedSource).toBe(sourceJournal);
			expect(readFileSync(originalPath, "utf8")).toBe(originalJournal);
			expect(journals()).toHaveLength(adopted && choice === "fork" ? 2 : 1);
			expect(createFork.mock.calls.filter(([path]) => path === sourcePath)).toHaveLength(
				choice === "fork" && !blockedAtChoice ? 1 : 0,
			);
			expect(switchTargets).toHaveLength(blockedAtChoice ? 1 : 2);
			const targetPath = switchTargets.at(1);
			expect(handoffPath).toBe(adopted ? targetPath : undefined);
			const expectedPath = adopted ? targetPath : originalPath;
			expect(runtime.session.sessionFile).toBe(expectedPath);
			expect(runtime.session.sessionManager.getCwd()).toBe(tempDir);
			assert(expectedPath !== undefined, "Expected a persisted current session");
			expect(readFileSync(expectedPath, "utf8")).toContain(adopted ? "Original content" : "Keep this conversation");
			expect(runtime.session === originalSession).toBe(!adopted);
			expect(originalSession.extensionRunner.uiSignal.aborted).toBe(adopted);
			expect(outcome.kind).toBe(adopted ? "error" : "result");
			const expectedResult = action === "resume" ? { cancelled: true } : { kind: "handled" };
			expect(outcome.kind === "error" ? outcome.error instanceof SettingsPersistenceError : outcome.result).toEqual(
				adopted ? true : expectedResult,
			);
			await expectSettingsWriteWarnings(terminal, adopted ? 0 : 1);
		} finally {
			if (settings.backup !== undefined) {
				rmdirSync(settingsPath);
				writeFileSync(settingsPath, settings.backup);
				runtime.session.settingsManager.setShowImages(true);
				await requireSettingsWrites(runtime.session.settingsManager);
			}
		}
	},
);
