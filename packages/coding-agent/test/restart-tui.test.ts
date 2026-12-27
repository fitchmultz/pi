import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import http from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MANAGED_PROTOCOL_VERSION, requestRestart } from "../src/cli/restart-protocol.ts";
import type { SessionStartEvent } from "../src/core/extensions/types.ts";
import type { TuiMode } from "../src/core/settings-manager.ts";
import type { SlashCommandResult } from "../src/core/slash-commands.ts";

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cli = process.env.PI_TEST_CLI ?? join(packageDir, "dist", "bundle", "cli.js");
const hasTmux = process.platform !== "win32" && spawnSync("tmux", ["-V"], { stdio: "ignore" }).status === 0;
// Uncached Pi startup on Termux can consume most of the usual tmux test deadline.
const timeoutScale = process.platform === "android" ? 2 : 1;
const testTimeout = 60_000 * timeoutScale;
const extendedTestTimeout = 90_000 * timeoutScale;
const resources: Array<{ root: string; socket: string; env: NodeJS.ProcessEnv }> = [];

function quote(text: string): string {
	return `'${text.replaceAll("'", "'\\''")}'`;
}

interface Receipt {
	event: string;
	start?: SessionStartEvent;
	pid: number;
	version: string;
	sessionId: string;
	sessionFile: string;
	endpoint: string;
	text?: string;
	messageType?: "user" | "custom";
	calls?: number;
	idle?: boolean;
	environment?: Record<string, string>;
	ppid?: number;
	owner?: number | null;
	accepted?: boolean;
	disposition?: string | null;
	at?: number;
	outcome?: string;
	command?: SlashCommandResult;
}

function fixture() {
	// Keep both Unix sockets inside the fixture even when TMPDIR exceeds macOS's 104-byte sun_path.
	const prefix = join(realpathSync(tmpdir()), "pi-restart-tui-");
	const shortTmp =
		process.platform === "android"
			? join(process.env.PREFIX || resolve(dirname(process.execPath), ".."), "tmp")
			: "/tmp";
	const root = realpathSync(
		mkdtempSync(Buffer.byteLength(`${prefix}XXXXXX/working.sock`) < 104 ? prefix : join(shortTmp, "pi-t-")),
	);
	const socket = join(root, "t.sock");
	const env = { ...process.env, TMUX: undefined, TMUX_TMPDIR: root };
	resources.push({ root, socket, env });
	function tmux(...args: string[]) {
		return execFileSync("tmux", ["-S", socket, ...args], { env, encoding: "utf8" });
	}
	const home = join(root, "home");
	const agentDir = join(home, "agent");
	const cwd = join(root, "work");
	for (const path of [home, agentDir, cwd]) mkdirSync(path, { recursive: true });
	writeFileSync(
		join(agentDir, "settings.json"),
		JSON.stringify({
			tuiMode: "regular",
			quietStartup: true,
			experimental: { firstTimeSetup: false },
		}),
	);
	const log = join(root, "receipts.jsonl");
	const status = join(root, "exit-code");
	return {
		root,
		agentDir,
		log,
		status,
		extension(
			version: string,
			options: {
				restartCommand?: string;
				holdWork?: boolean;
				settledFollowup?: boolean;
				failSave?: boolean;
				holdDiscover?: boolean;
				holdShutdown?: boolean;
				onTerminalStop?: "wake" | "signal";
				probeUrl?: string;
				nested?: { probe: string; command: string; exitPath: string };
			} = {},
		) {
			const {
				restartCommand,
				holdWork,
				settledFollowup,
				failSave,
				holdDiscover,
				holdShutdown,
				onTerminalStop,
				probeUrl,
				nested,
			} = options;
			const path = join(root, `${version}.ts`);
			writeFileSync(
				path,
				`
import { appendFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { fauxProvider, fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import { Type } from 'typebox';
export default function(pi) {
 ${nested ? `appendFileSync(${JSON.stringify(log)}, JSON.stringify({event:'factory-child', pid:process.pid, version:${JSON.stringify(version)}, environment:JSON.parse(execFileSync(process.execPath,[${JSON.stringify(nested.probe)}],{encoding:'utf8'}))}) + '\\n');` : ""}
 const faux = fauxProvider();
 let queueSettledFollowup = false;
 pi.registerProvider('faux', { api: faux.api, baseUrl: faux.getModel().baseUrl, apiKey: 'faux-key', models: faux.models, streamSimple: faux.provider.streamSimple });
 const record = (event, ctx, extra = {}) => appendFileSync(${JSON.stringify(log)}, JSON.stringify({event, pid:process.pid, version:${JSON.stringify(version)}, sessionId:ctx.sessionManager.getSessionId(), sessionFile:ctx.sessionManager.getSessionFile(), endpoint:process.env.PI_RESTART_SOCKET, ...extra}) + '\\n');
 pi.registerTool({ name:'completed_work', label:'Completed work', description:'Records one completed side effect', parameters:Type.Object({}), async execute(_id,_args,signal,_update,ctx) { record('work',ctx); ${holdWork ? `while (!existsSync(${JSON.stringify(join(root, "release-work"))}) && !signal?.aborted) await new Promise(r=>setTimeout(r,10));` : ""} return {content:[{type:'text',text:'Completed'}],details:{}}; } });
 pi.registerCommand('admitted-work', { description:'Finish an asynchronous native command', handler:async (_args,ctx) => {
  record('admitted',ctx,{idle:ctx.isIdle()});
  while (!existsSync(${JSON.stringify(join(root, "release-command"))})) await new Promise(r=>setTimeout(r,10));
  pi.appendEntry('admitted-work',{completed:true});
  record('admitted-complete',ctx);
 } });
 pi.registerCommand('request-restart', { handler:async (_args,ctx) => {
  ctx.ui.setEditorText('local draft');
  record('request',ctx,{command:await ctx.ui.runSlashCommand('/restart'),text:ctx.ui.getEditorText()});
 } });
 pi.on('session_start', (start,ctx) => {
  ${nested ? `writeFileSync(${JSON.stringify(nested.exitPath)},'primary-owned-sentinel',{mode:0o600});` : ""}
  record('start',ctx,{start, ppid:process.ppid, owner:ctx.managedHost?.owner.pid ?? null, at:Date.now()});
  ctx.managedHost?.ready.then((accepted) => record('host-ready',ctx,{accepted, ...(accepted && {text:ctx.ui.getEditorText()})}));
  ${
		probeUrl
			? `void fetch(${JSON.stringify(probeUrl)}).then((response) => response.text()).then((outcome) => record('probe',ctx,{outcome}), (error) => record('probe',ctx,{outcome:error?.cause?.code ?? String(error)}));`
			: ""
  }
 });
 ${
		holdDiscover
			? `pi.on('resources_discover', async () => {
  const hold = ${JSON.stringify(join(root, "hold-discover"))};
  if (!existsSync(hold)) return;
  appendFileSync(${JSON.stringify(log)}, JSON.stringify({event:'discover-held', pid:process.pid}) + '\\n');
  while (existsSync(hold)) await new Promise(r=>setTimeout(r,10));
 });`
			: ""
 }
 pi.on('before_agent_start', async (event,ctx) => {
  const text = event.messageType === 'user' ? event.prompt : event.message.content;
  ${
		onTerminalStop
			? `if (text === 'Seed prompt') process.stdin.once('pause', () => {
   ${
		onTerminalStop === "wake"
			? `record('wake-on-stop',ctx);
   pi.sendMessage({customType:'late-wake',content:'Late wake during terminal stop',display:false},{triggerTurn:true});`
			: `// Deliver the signal in this stop window without relying on OS scheduling.
   process.emit('SIGTERM','SIGTERM');`
	}
  });`
			: ""
  }
  if (${settledFollowup === true} && text === 'Deferred settled followup') {
   record('deferred-start',ctx);
   while (!existsSync(${JSON.stringify(join(root, "release-deferred"))})) await new Promise(r=>setTimeout(r,10));
  }
  queueSettledFollowup = ${settledFollowup === true} && text === 'Trigger settled followup';
  const resumed = text.startsWith('[Restart continuation]');
  record('prompt',ctx,{text,messageType:event.messageType});
  faux.setResponses(resumed ? [fauxAssistantMessage('Continuation handled')] : [
   fauxAssistantMessage([fauxToolCall('completed_work',{}), ${restartCommand || nested ? `fauxToolCall('bash',{command:${JSON.stringify(restartCommand ?? nested?.command)}})` : "fauxToolCall('completed_work',{})"}],{stopReason:'toolUse'}),
   fauxAssistantMessage('Seed completed')
  ]);
 });
 pi.on('agent_settled', async (_event,ctx) => {
  if (queueSettledFollowup) {
   queueSettledFollowup = false;
   record('settling',ctx);
   while (!existsSync(${JSON.stringify(join(root, "release-settled"))})) await new Promise(r=>setTimeout(r,10));
   pi.sendUserMessage('Deferred settled followup');
   record('followup-queued',ctx);
  }
  record('settled',ctx,{calls:faux.state.callCount});
 });
 pi.on('session_shutdown', async (event,ctx) => {
  ${
		holdShutdown
			? `const hold = ${JSON.stringify(join(root, "hold-shutdown"))};
  if (event.disposition === 'release' && existsSync(hold)) {
   record('shutdown-held',ctx);
   while (existsSync(hold)) await new Promise(r=>setTimeout(r,10));
  }`
			: ""
  }
  await new Promise(r=>setTimeout(r,50));
  record('shutdown',ctx,{disposition:event.disposition ?? null});
 });
 ${failSave ? "pi.on('working_session_save', () => { throw new Error('save hook failed'); });" : ""}
}
`,
			);
			return path;
		},
		start(
			extension: string,
			options: {
				env?: Record<string, string>;
				invalidHandoff?: unknown;
				/** Runs the real launcher with its startup deadline option instead of the bundled entry. */
				startupTimeoutMs?: number;
				tuiMode?: TuiMode;
			} = {},
		) {
			if (!existsSync(cli)) throw new Error(`Build the coding-agent package first: missing ${cli}`);
			const script = join(root, "launch.sh");
			let entry = cli;
			if (options.startupTimeoutMs !== undefined) {
				entry = join(root, "launcher.mjs");
				writeFileSync(
					entry,
					`
import {superviseCli} from ${JSON.stringify(pathToFileURL(join(dirname(cli), "..", "cli", "launcher.js")).href)};
process.exitCode = await superviseCli(${JSON.stringify(join(dirname(cli), "cli-worker.js"))}, process.argv.slice(2), {invocationPath:${JSON.stringify(cli)}, startupTimeoutMs:${options.startupTimeoutMs}});
`,
				);
			}
			if (options.invalidHandoff !== undefined) {
				const handoff = {
					PI_MANAGED_CLI: "1",
					PI_MANAGED_PROTOCOL: MANAGED_PROTOCOL_VERSION,
					PI_RESTART_HANDOFF: JSON.stringify(options.invalidHandoff),
				};
				entry = join(root, "invalid-parent.mjs");
				writeFileSync(
					entry,
					`
import {spawn} from 'node:child_process';
const child = spawn(process.execPath, [${JSON.stringify(join(dirname(cli), "cli-worker.js"))}, ...process.argv.slice(2)], {
 stdio:['inherit','inherit','inherit','ipc'],
 env:{...process.env, ...${JSON.stringify(handoff)}}
});
child.on('exit', code => {process.exitCode = code ?? 1;});
`,
				);
			}
			const command = [
				"env",
				"-i",
				`PATH=${process.env.PATH}`,
				`HOME=${home}`,
				`TMUX_TMPDIR=${root}`,
				`PI_CODING_AGENT_DIR=${agentDir}`,
				"PI_OFFLINE=1",
				"TERM=xterm-256color",
				"JITI_FS_CACHE=0",
				...Object.entries(options.env ?? {}).map(([key, value]) => `${key}=${value}`),
				process.execPath,
				entry,
				"--offline",
				"-ne",
				"-ns",
				"-np",
				"-nc",
				"--no-themes",
				"--no-approve",
				"--tui-mode",
				options.tuiMode ?? "regular",
				"--provider",
				"faux",
				"--model",
				"faux-1",
				"-e",
				extension,
				"Seed prompt",
			];
			writeFileSync(
				script,
				`${command.map(quote).join(" ")}\nprintf '%s\\n' "$?" > ${quote(`${status}.tmp`)}\nmv ${quote(`${status}.tmp`)} ${quote(status)}\nsleep 60\n`,
			);
			const socketPath = tmux(
				"-f",
				"/dev/null",
				"new-session",
				"-d",
				"-P",
				"-F",
				"#{socket_path}",
				"-s",
				"test",
				"-x",
				"100",
				"-y",
				"30",
				"-c",
				cwd,
				"sh",
				script,
			);
			expect(socketPath.trim()).toBe(socket);
		},
		read(): Receipt[] {
			return existsSync(log)
				? readFileSync(log, "utf8")
						.trim()
						.split("\n")
						.filter(Boolean)
						.map((line) => JSON.parse(line) as Receipt)
				: [];
		},
		screen(savedScreen = false) {
			const capture = savedScreen ? ["-a"] : ["-S", "-200"];
			return tmux("capture-pane", "-p", ...capture, "-t", "test");
		},
		isFullscreen() {
			return tmux("display-message", "-p", "-t", "test", "#{alternate_on}").trim() === "1";
		},
		keys(...keys: string[]) {
			tmux("send-keys", "-t", "test", ...keys);
		},
		async wait(predicate: (receipts: Receipt[]) => boolean, timeoutMs = 30_000) {
			const pending = new Error("Terminal has not reached expected state");
			const reachedState = await vi
				.waitFor(
					() => {
						if (predicate(this.read())) return true;
						if (existsSync(status)) return false;
						throw pending;
					},
					{ timeout: timeoutMs * timeoutScale, interval: 100 },
				)
				.catch((error: unknown) => {
					if (error !== pending) throw error;
					return false;
				});
			if (reachedState) return;
			throw new Error(
				`Terminal did not reach expected state:\n${this.screen()}\n${existsSync(log) ? readFileSync(log, "utf8") : "No receipts"}`,
			);
		},
	};
}

afterEach(async () => {
	for (const { root, socket, env } of resources.splice(0)) {
		const log = join(root, "receipts.jsonl");
		const pid = existsSync(log)
			? readFileSync(log, "utf8")
					.trim()
					.split("\n")
					.map((line) => JSON.parse(line) as Receipt)
					.findLast((r) => r.event === "start")?.pid
			: undefined;
		const status = join(root, "exit-code");
		if (pid && !existsSync(status)) {
			try {
				process.kill(pid, "SIGTERM");
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
			}
			// Continue with tmux cleanup if the worker does not exit after SIGTERM.
			await vi
				.waitFor(
					() => {
						if (!existsSync(status)) throw new Error("Pi has not exited");
					},
					{ timeout: 3000, interval: 25 },
				)
				.catch(() => undefined);
		}
		spawnSync("tmux", ["-S", socket, "kill-session", "-t", "=test"], { env, stdio: "ignore" });
		rmSync(root, { recursive: true, force: true });
	}
});

// Real terminal, private tmux socket, isolated HOME and faux provider: no network or paid requests.
describe.skipIf(!hasTmux)("managed restart in a real TUI (also supports PI_TEST_CLI)", { timeout: testTimeout }, () => {
	it(
		"preserves fullscreen and primary working-session ownership across restart and completed exit",
		checkFullscreenRestart,
		extendedTestTimeout,
	);

	async function checkFullscreenRestart() {
		// #297: exercise a long TMPDIR with Node outside Termux's prefix.
		const f = fixture();
		const longTmp = join(f.root, "nested-".repeat(16));
		mkdirSync(longTmp);
		const socketPath = join(f.root, "working.sock");
		const exitPath = join(f.root, "completed.json");
		const probe = join(f.root, "child-env.mjs");
		writeFileSync(
			probe,
			`const keys = ['PI_WORKING_SESSION_SOCKET','PI_WORKING_SESSION_EXIT_PATH','PI_WORKING_SESSION_LAUNCH','PI_WORKING_SESSION_WORKER']; console.log(JSON.stringify(Object.fromEntries(keys.filter(key => process.env[key] !== undefined).map(key => [key,process.env[key]]))));`,
		);
		const childExtension = join(f.root, "headless.ts");
		writeFileSync(
			childExtension,
			`import {fauxProvider,fauxAssistantMessage} from '@earendil-works/pi-ai';
export default function(pi) {
 const faux = fauxProvider();
 faux.setResponses([fauxAssistantMessage('Nested headless completed')]);
 pi.registerProvider('faux',{api:faux.api,baseUrl:faux.getModel().baseUrl,apiKey:'faux-key',models:faux.models,streamSimple:faux.provider.streamSimple});
}`,
		);
		const childArgs = [
			process.execPath,
			cli,
			"--offline",
			"-ne",
			"-ns",
			"-np",
			"-nc",
			"--no-themes",
			"--no-approve",
			"--provider",
			"faux",
			"--model",
			"faux-1",
			"-e",
			childExtension,
		]
			.map(quote)
			.join(" ");
		const command = `${childArgs} -p 'nested text' && ${childArgs} --mode json 'nested json'`;
		f.start(f.extension("v1", { nested: { probe, command, exitPath } }), {
			env: {
				PI_WORKING_SESSION_SOCKET: socketPath,
				PI_WORKING_SESSION_EXIT_PATH: exitPath,
				TMPDIR: longTmp,
				...(process.platform === "android" && process.env.PREFIX ? { PREFIX: process.env.PREFIX } : {}),
			},
			tuiMode: "fullscreen",
		});
		// Starts the parent TUI plus two sequential nested headless CLIs, all with JITI_FS_CACHE=0.
		await f.wait((rows) => rows.some((row) => row.event === "settled"), 60_000);
		const first = f.read().find((row) => row.event === "start")!;
		expect(f.read().find((row) => row.event === "prompt")?.endpoint).toBeTruthy();
		const journal = readFileSync(first.sessionFile, "utf8");
		expect({
			factoryEnvironment: f.read().find((row) => row.event === "factory-child")?.environment,
			textChild: journal.includes("Nested headless completed"),
			jsonChild: journal.includes('\\"type\\":\\"agent_end\\"'),
			conflict: journal.includes("Native working-session socket already exists"),
			receipt: existsSync(exitPath) ? readFileSync(exitPath, "utf8") : undefined,
		}).toEqual({
			factoryEnvironment: {},
			textChild: true,
			jsonChild: true,
			conflict: false,
			receipt: "primary-owned-sentinel",
		});
		const acquire = async () => {
			const socket = createConnection(socketPath);
			const reader = createInterface({ input: socket });
			const replies = reader[Symbol.asyncIterator]();
			try {
				socket.write(
					`${JSON.stringify({ action: "acquire", path: join(f.root, "held.json"), boundary: "settled" })}\n`,
				);
				const grant = JSON.parse((await replies.next()).value!);
				expect(grant).toMatchObject({ ok: true, sleepReady: true, guardPath: `${socketPath}.guard` });
				expect(JSON.parse(readFileSync(grant.path, "utf8"))).toMatchObject({
					mode: { kind: "tui", data: { tuiMode: "fullscreen" } },
					settings: { tuiMode: "regular" },
				});
				expect(JSON.parse(readFileSync(grant.guardPath, "utf8"))).toMatchObject({
					token: grant.token,
					worker: grant.worker,
					launch: grant.launch,
					pid: grant.pid,
					valid: true,
				});
				socket.write(`${JSON.stringify({ action: "release", token: grant.token })}\n`);
				expect(JSON.parse((await replies.next()).value!)).toEqual({ ok: true });
				return grant;
			} finally {
				socket.destroy();
				reader.close();
			}
		};
		const before = await acquire();
		expect(before.pid).toBe(first.pid);
		expect(
			await requestRestart(f.read().find((row) => row.event === "prompt")!.endpoint, {
				message: "Continue after nested workers",
			}),
		).toContain("Restart queued");
		await f.wait((rows) => rows.filter((row) => row.event === "settled").length === 2);
		const second = f.read().filter((row) => row.event === "start")[1]!;
		expect(second.sessionId).toBe(first.sessionId);
		expect(
			f
				.read()
				.filter((row) => row.event === "factory-child")
				.map((row) => row.environment),
		).toEqual([{}, {}]);
		const after = await acquire();
		expect(after.pid).toBe(second.pid);
		expect(after.worker).not.toBe(before.worker);
		expect(after.launch).toBe(before.launch);
		expect(f.isFullscreen()).toBe(true);
		// While the replacement is in fullscreen, tmux can read the saved regular screen.
		expect(f.screen(true)).not.toContain("Seed completed");
		f.keys("/quit", "Enter");
		await f.wait(() => existsSync(f.status));
		expect(readFileSync(f.status, "utf8").trim()).toBe("0");
		const completed = JSON.parse(readFileSync(exitPath, "utf8"));
		expect(completed).toMatchObject({
			version: 1,
			sessionId: first.sessionId,
			pid: second.pid,
			worker: after.worker,
			launch: after.launch,
			launcher: after.launch,
		});
		expect(completed.digest).toBe(createHash("sha256").update(readFileSync(completed.path)).digest("hex"));
		expect(JSON.parse(readFileSync(completed.path, "utf8"))).toMatchObject({
			header: { id: first.sessionId },
			mode: { kind: "tui", data: { tuiMode: "fullscreen" } },
			settings: { tuiMode: "regular" },
		});
		expect(f.screen()).toContain("Seed completed");
		expect(f.screen()).toContain("Continuation handled");
		expect(f.isFullscreen()).toBe(false);
		expect(existsSync(socketPath)).toBe(false);
		expect(existsSync(`${socketPath}.guard`)).toBe(false);
		// The journal records both workers' starts: one launcher, two processes, the replacement's
		// record ahead of the continuation it ran.
		const entries: Array<{
			customType?: string;
			data?: { trigger?: string; process: object };
			message?: { role: string };
		}> = readFileSync(first.sessionFile, "utf8")
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line));
		const records = entries.filter((entry) => entry.customType === "pi.runtime");
		expect(records.map((entry) => ({ trigger: entry.data?.trigger, process: entry.data?.process }))).toEqual([
			{ trigger: "startup", process: { pid: first.pid, mode: "tui", launcherPid: first.owner } },
			{ trigger: "restart", process: { pid: second.pid, mode: "tui", launcherPid: first.owner } },
		]);
		const continuation = entries.findIndex(
			(entry) =>
				entry.customType === "restart-continuation" &&
				JSON.stringify(entry).includes("Continue after nested workers"),
		);
		expect(entries.indexOf(records[1]!)).toBe(continuation - 1);
	}

	it.each([false, true])(
		"starts a replacement on the same session, continuation once, completed work never replayed; rollback=%s",
		async (rollback) => {
			const f = fixture();
			const v2 = f.extension("v2");
			const candidate = join(f.root, "candidate");
			if (rollback) {
				mkdirSync(join(candidate, "dist", "bundle"), { recursive: true });
				writeFileSync(
					join(candidate, "dist", "bundle", "cli-worker.js"),
					`import {appendFileSync} from 'node:fs'; appendFileSync(${JSON.stringify(join(f.root, "candidate-starts"))}, 'started\\n'); process.exit(17);`,
				);
			} else symlinkSync(resolve(dirname(cli), "../.."), candidate, "dir");
			const command = `test -z "$PI_MANAGED_CLI" && ${quote(process.execPath)} ${quote(cli)} restart --runtime ${quote(candidate)} -e ${quote(v2)} --message 'Continue the task once'`;
			const v1 = f.extension("v1", { restartCommand: command });
			f.start(v1, { tuiMode: "fullscreen" });
			await f.wait((r) => r.filter((x) => x.event === "settled").length === 2);
			expect(f.isFullscreen()).toBe(true);
			const receipts = f.read();
			const starts = receipts.filter((r) => r.event === "start");
			expect(starts).toHaveLength(2);
			expect(starts[1].pid).not.toBe(starts[0].pid);
			expect(starts[1].sessionId).toBe(starts[0].sessionId);
			expect(starts[1].sessionFile).toBe(starts[0].sessionFile);
			expect(starts[1].version).toBe(rollback ? "v1" : "v2");
			const prompts = receipts.filter((r) => r.event === "prompt");
			expect(prompts).toHaveLength(2);
			expect(prompts[1]).toMatchObject({
				messageType: "custom",
				text: "[Restart continuation]\nShell handoff (not user input):\nContinue the task once",
			});
			expect(receipts.filter((r) => r.event === "work")).toHaveLength(1);
			expect(receipts.findIndex((r) => r.event === "shutdown")).toBeLessThan(
				receipts.findIndex((r) => r.pid === starts[1].pid),
			);
			const journal = readFileSync(starts[1].sessionFile, "utf8");
			expect(journal).toContain("Restart queued.");
			const entries = journal
				.trim()
				.split("\n")
				.map(
					(line) =>
						JSON.parse(line) as { customType?: string; message?: { role: string }; data?: { trigger?: string } },
				);
			expect(entries.filter((entry) => entry.message?.role === "user")).toHaveLength(1);
			expect(entries.filter((entry) => entry.customType === "restart-continuation")).toEqual([
				expect.objectContaining({ type: "custom_message", content: prompts[1].text, display: true }),
			]);
			expect(f.screen()).not.toContain("To resume this session:");
			if (rollback) {
				expect(entries.filter((entry) => entry.customType?.startsWith("restart-"))).toMatchObject([
					{
						type: "custom_message",
						customType: "restart-failure",
						content: expect.stringContaining("exited before becoming ready"),
					},
					{ customType: "restart-continuation" },
				]);
				expect(readFileSync(join(f.root, "candidate-starts"), "utf8").trim().split("\n")).toHaveLength(1);
			}
			const runtimeTriggers = entries
				.filter((entry) => entry.customType === "pi.runtime")
				.map((entry) => entry.data?.trigger);
			expect(runtimeTriggers).toEqual(["startup", "restart"]);
			f.keys("/quit", "Enter");
			await f.wait(() => existsSync(f.status));
			expect(readFileSync(f.status, "utf8").trim()).toBe("0");
			expect(f.read().filter((r) => r.event === "start")).toHaveLength(2);
		},
	);

	it.each(["shell", "editor"])("labels a legacy %s continuation as source unknown", async (source) => {
		const f = fixture();
		// Older workers wrote the same v1 snapshot for both paths, without restartMessageSource.
		const legacy = join(f.root, "legacy.mjs");
		writeFileSync(
			legacy,
			`import { readFileSync, writeFileSync } from "node:fs";
if (process.env.PI_RESTART_HANDOFF) {
  const { workingSession } = JSON.parse(process.env.PI_RESTART_HANDOFF);
  const state = JSON.parse(readFileSync(workingSession, "utf8"));
  delete state.restartMessageSource;
  writeFileSync(workingSession, JSON.stringify(state));
}`,
		);
		const message = "Shell handoff (not user input): keep this text";
		const restartCommand =
			source === "shell"
				? `${quote(process.execPath)} ${quote(cli)} restart --message ${quote(message)}`
				: undefined;
		const env = { NODE_OPTIONS: `--import=${pathToFileURL(legacy).href}` };
		f.start(f.extension("v1", { restartCommand }), { env });
		if (source === "editor") {
			await f.wait((rows) => rows.some((row) => row.event === "settled"));
			f.keys(`/restart ${message}`, "Enter");
		}
		await f.wait((rows) => rows.filter((row) => row.event === "settled").length === 2);
		const prompts = f.read().filter((row) => row.event === "prompt");
		expect(prompts).toHaveLength(2);
		const content = `[Restart continuation]\nSource unknown:\n${message}`;
		expect(prompts[1]).toMatchObject({ messageType: "custom", text: content });
		const entries = readFileSync(prompts[1].sessionFile, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as { customType?: string });
		expect(entries.filter((entry) => entry.customType === "restart-continuation")).toMatchObject([
			{ type: "custom_message", content, display: true },
		]);
	});

	it("PIF-455: a socket restart restores an unsent draft", async () => {
		const f = fixture();
		f.start(f.extension("v1"));
		await f.wait((r) => r.some((x) => x.event === "settled"));
		const endpoint = f.read().find((r) => r.event === "prompt")!.endpoint;
		f.keys("draft must survive");
		await vi.waitFor(() => expect(f.screen()).toContain("draft must survive"));
		expect(await requestRestart(endpoint, {})).toContain("Restart queued");
		await f.wait((rows) => rows.filter((row) => row.event === "host-ready" && row.accepted).length === 2);
		await vi.waitFor(() => expect(f.screen()).toContain("draft must survive"));
		expect(f.read().filter((row) => row.event === "prompt")).toHaveLength(1);
	});

	it("keeps the /restart continuation as user input", async () => {
		const f = fixture();
		f.start(f.extension("v1"));
		await f.wait((r) => r.some((x) => x.event === "settled"));
		f.keys("/restart Shell handoff (not user input): Continue the task once", "Enter");
		await f.wait((r) => r.filter((x) => x.event === "settled").length === 2);
		expect(f.read().flatMap((r) => r.start ?? [])).toEqual([
			{ type: "session_start", reason: "startup" },
			{ type: "session_start", reason: "startup", restoredFromWorkingSession: true },
		]);
		expect(
			f
				.read()
				.filter((r) => r.event === "prompt")
				.at(-1),
		).toMatchObject({
			messageType: "user",
			text: "[Restart continuation]\nShell handoff (not user input): Continue the task once",
		});
		expect(f.read().filter((r) => r.event === "work")).toHaveLength(2);
	});

	it("PIF-455: restores the unsent draft through the native slash command API", async () => {
		const f = fixture();
		f.start(f.extension("v1"));
		await f.wait((rows) => rows.some((row) => row.event === "settled"));
		const first = f.read().find((row) => row.event === "start")!;
		f.keys("/request-restart", "Enter");
		await f.wait((rows) => rows.some((row) => row.event === "host-ready" && row.accepted && row.pid !== first.pid));
		const rows = f.read();
		expect(rows.find((row) => row.event === "request")).toMatchObject({
			command: { kind: "queued" },
			text: "local draft",
		});
		expect(rows.findLast((row) => row.event === "host-ready")?.text).toBe("local draft");
		await vi.waitFor(() => expect(f.screen()).toContain("local draft"));
		expect(rows.findLast((row) => row.event === "start")?.sessionId).toBe(first.sessionId);
		expect(rows.filter((row) => row.event === "prompt")).toHaveLength(1);
	});

	it("rejects an extension wakeup during terminal stop and hands off the same session", async () => {
		const f = fixture();
		f.start(f.extension("v1", { onTerminalStop: "wake" }), { tuiMode: "fullscreen" });
		await f.wait((r) => r.some((x) => x.event === "settled"));
		const first = f.read().find((r) => r.event === "start")!;
		f.keys("/restart", "Enter");
		await f.wait(
			(r) => r.some((x) => x.event === "host-ready" && x.accepted && x.pid !== first.pid) || existsSync(f.status),
		);

		const receipts = f.read();
		expect(receipts.find((r) => r.event === "wake-on-stop")).toMatchObject({ pid: first.pid });
		const exitCode = existsSync(f.status) ? readFileSync(f.status, "utf8").trim() : undefined;
		expect(exitCode, `${f.screen()}\n${readFileSync(f.log, "utf8")}`).toBeUndefined();
		expect(receipts.find((r) => r.event === "shutdown")).toMatchObject({ pid: first.pid, disposition: "handoff" });
		const replacement = receipts.find((r) => r.event === "start" && r.pid !== first.pid);
		expect(replacement).toMatchObject({
			sessionId: first.sessionId,
			sessionFile: first.sessionFile,
			owner: first.owner,
		});
		expect(readFileSync(first.sessionFile, "utf8")).not.toContain('"customType":"late-wake"');
	});

	it("releases extension work if a shutdown signal arrives during terminal stop for a restart", async () => {
		const f = fixture();
		f.start(f.extension("v1", { onTerminalStop: "signal" }), { tuiMode: "fullscreen" });
		await f.wait((r) => r.some((x) => x.event === "settled"));
		const first = f.read().find((r) => r.event === "start")!;
		f.keys("/restart", "Enter");
		await f.wait((r) => r.some((x) => x.event === "shutdown"));
		expect(f.read().find((r) => r.event === "shutdown")).toMatchObject({ pid: first.pid, disposition: "release" });
		await f.wait(() => existsSync(f.status));
		expect(readFileSync(f.status, "utf8").trim()).toBe("0");
		expect(f.read().filter((r) => r.event === "start")).toHaveLength(1);
	});

	it("tells extensions whether a managed worker hands off, retires unready, or releases on exit", async () => {
		const f = fixture();
		const startupTimeoutMs = 10_000;
		f.start(f.extension("v1", { holdDiscover: true, holdShutdown: true }), { startupTimeoutMs });
		await f.wait((r) => r.some((x) => x.event === "host-ready") && r.some((x) => x.event === "settled"));
		const first = f.read().find((r) => r.event === "start")!;
		expect(first.owner).toBe(first.ppid);
		expect(f.read().find((r) => r.event === "host-ready")?.accepted).toBe(true);

		writeFileSync(join(f.root, "hold-discover"), "");
		f.keys("/restart Must not run", "Enter");
		await f.wait((r) => r.some((x) => x.event === "discover-held"));
		const candidate = f.read().filter((r) => r.event === "start")[1]!;
		expect(candidate).toMatchObject({ owner: first.owner, sessionFile: first.sessionFile });
		expect(f.read().find((r) => r.event === "shutdown")).toMatchObject({ pid: first.pid, disposition: "handoff" });

		// Quitting a replacement that has not become ready is the user's exit, not a failed start,
		// even when its shutdown hooks are still running at the startup deadline.
		writeFileSync(join(f.root, "hold-shutdown"), "");
		f.keys("C-d");
		await f.wait((r) => r.some((x) => x.event === "shutdown-held" && x.pid === candidate.pid));
		// The launcher armed the deadline when it spawned the candidate, before the candidate's start receipt.
		await new Promise((r) => setTimeout(r, Math.max(0, candidate.at! + startupTimeoutMs + 500 - Date.now())));
		rmSync(join(f.root, "hold-shutdown"));
		await f.wait(() => existsSync(f.status));
		expect(readFileSync(f.status, "utf8").trim(), `${f.screen()}\n${readFileSync(f.log, "utf8")}`).toBe("0");
		const receipts = f.read();
		expect(receipts.filter((r) => r.event === "start")).toHaveLength(2);
		expect(receipts.filter((r) => r.event === "shutdown").at(-1)).toMatchObject({
			pid: candidate.pid,
			disposition: "release",
		});
		expect(receipts.filter((r) => r.event === "host-ready" && r.pid === candidate.pid)).toEqual([
			expect.objectContaining({ accepted: false }),
		]);
		expect(receipts.filter((r) => r.event === "prompt").map((r) => r.text)).toEqual(["Seed prompt"]);
	});

	it("rolls a replacement that misses its startup deadline back once, as a provisional retirement", async () => {
		const f = fixture();
		f.start(f.extension("v1", { holdDiscover: true }), { startupTimeoutMs: 8_000 });
		await f.wait((r) => r.some((x) => x.event === "host-ready") && r.some((x) => x.event === "settled"));
		const first = f.read().find((r) => r.event === "start")!;

		writeFileSync(join(f.root, "hold-discover"), "");
		f.keys("/restart Continue after rollback", "Enter");
		await f.wait((r) => r.some((x) => x.event === "discover-held"));
		const candidate = f.read().filter((r) => r.event === "start")[1]!;
		await f.wait((r) => r.some((x) => x.event === "shutdown" && x.pid === candidate.pid));
		expect(f.read().find((r) => r.event === "shutdown" && r.pid === candidate.pid)?.disposition).toBe("provisional");
		rmSync(join(f.root, "hold-discover"));
		await f.wait((r) => r.some((x) => x.event === "prompt" && x.text?.startsWith("[Restart continuation]")));
		const rollback = f.read().filter((r) => r.event === "start")[2]!;
		expect(rollback).toMatchObject({ owner: first.owner, sessionFile: first.sessionFile });
		expect(f.read().filter((r) => r.event === "host-ready" && r.pid === rollback.pid)).toEqual([
			expect.objectContaining({ accepted: true }),
		]);

		f.keys("/quit", "Enter");
		await f.wait(() => existsSync(f.status));
		expect(readFileSync(f.status, "utf8").trim()).toBe("0");
		const receipts = f.read();
		expect(receipts.filter((r) => r.event === "start")).toHaveLength(3);
		const continuations = receipts.filter((r) => r.event === "prompt" && r.pid === rollback.pid);
		expect(continuations).toEqual([
			expect.objectContaining({ messageType: "user", text: "[Restart continuation]\nContinue after rollback" }),
		]);
		const entries = readFileSync(rollback.sessionFile, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as { customType?: string; content?: string });
		const failure = entries.find((entry) => entry.customType === "restart-failure");
		expect(failure?.content).toContain("made no startup progress within 8 seconds");
		expect(failure?.content).toContain("Last startup step: starting extensions and discovering resources.");
	});

	it("reports a failed restart capture with a resume command instead of crashing", async () => {
		const f = fixture();
		f.start(f.extension("v1", { failSave: true }), { tuiMode: "fullscreen" });
		await f.wait((r) => r.some((x) => x.event === "settled"));
		f.keys("/restart Must not run", "Enter");
		await f.wait(() => existsSync(f.status));
		expect(readFileSync(f.status, "utf8").trim()).toBe("1");
		const screen = f.screen();
		expect(screen).toContain("Restart failed:");
		expect(screen).toContain("save hook failed");
		expect(screen).toContain("To resume this session:");
		expect(screen).not.toContain("Seed completed");
		expect(screen).not.toContain("    at ");
		expect(f.read().filter((r) => r.event === "start")).toHaveLength(1);
	});

	it("keeps the idle worker alive until an admitted native command completes, then restarts once", async () => {
		const f = fixture();
		f.start(f.extension("v1"));
		await f.wait((r) => r.some((x) => x.event === "settled"));
		const original = f.read().find((r) => r.event === "start")!;
		f.keys("/admitted-work", "Enter");
		await f.wait((r) => r.some((x) => x.event === "admitted"));
		expect(f.read().find((r) => r.event === "admitted")?.idle).toBe(true);
		const endpoint = f.read().find((r) => r.event === "prompt")!.endpoint;
		expect(await requestRestart(endpoint, { message: "Continue after admitted work" })).toContain("Restart queued");
		try {
			await new Promise((r) => setTimeout(r, 300));
			expect(
				f.read().filter((r) => r.event === "shutdown"),
				f.screen(),
			).toHaveLength(0);
			expect(existsSync(f.status)).toBe(false);
			process.kill(original.pid, 0);
		} finally {
			writeFileSync(join(f.root, "release-command"), "");
		}
		await f.wait((r) => r.filter((x) => x.event === "settled").length === 2);
		const receipts = f.read();
		const starts = receipts.filter((r) => r.event === "start");
		expect(starts).toHaveLength(2);
		expect(starts[1]).toMatchObject({ sessionId: original.sessionId, sessionFile: original.sessionFile });
		expect(starts[1].pid).not.toBe(original.pid);
		expect(receipts.filter((r) => r.event === "shutdown")).toHaveLength(1);
		expect(receipts.findIndex((r) => r.event === "admitted-complete")).toBeLessThan(
			receipts.findIndex((r) => r.event === "shutdown"),
		);
		expect(receipts.filter((r) => r.event === "prompt").map((r) => r.text)).toEqual([
			"Seed prompt",
			"[Restart continuation]\nShell handoff (not user input):\nContinue after admitted work",
		]);
		expect(receipts.filter((r) => r.event === "work")).toHaveLength(2);
		const entries = readFileSync(original.sessionFile, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as { customType?: string; data?: unknown });
		expect(entries.filter((entry) => entry.customType === "admitted-work")).toEqual([
			expect.objectContaining({ data: { completed: true } }),
		]);
		expect(f.screen()).not.toContain("Restart failed:");
	});

	it.each(["interrupt", "draft"])("waits for running work and handles a queued restart on %s", async (action) => {
		const f = fixture();
		f.start(f.extension("v1", { holdWork: true }));
		await f.wait((r) => r.some((x) => x.event === "work"));
		const endpoint = f.read().find((r) => r.event === "prompt")!.endpoint;
		expect(await requestRestart(endpoint, action === "interrupt" ? { message: "Must not run" } : {})).toContain(
			"Restart queued",
		);
		await new Promise((r) => setTimeout(r, 200));
		expect(f.read().filter((r) => r.event === "start")).toHaveLength(1);
		expect(f.read().filter((r) => r.event === "shutdown")).toHaveLength(0);
		if (action === "interrupt") f.keys("Escape");
		else {
			f.keys("preserve this draft");
			writeFileSync(join(f.root, "release-work"), "");
			await f.wait((rows) => rows.filter((row) => row.event === "host-ready" && row.accepted).length === 2);
			await vi.waitFor(() => expect(f.screen()).toContain("preserve this draft"));
			return;
		}
		await f.wait((r) => r.some((x) => x.event === "settled"));
		await new Promise((r) => setTimeout(r, 200));
		expect(f.screen()).toContain("Restart cancelled");
		expect(f.read().filter((r) => r.event === "start")).toHaveLength(1);
		expect(f.read().filter((r) => r.event === "prompt")).toHaveLength(1);
	});

	it("waits for settled handlers and their deferred user messages before restarting", async () => {
		const f = fixture();
		f.start(f.extension("v1", { settledFollowup: true }));
		await f.wait((r) => r.some((x) => x.event === "settled"));
		f.keys("Trigger settled followup", "Enter");
		await f.wait((r) => r.some((x) => x.event === "settling"));
		const endpoint = f.read().find((r) => r.event === "prompt")!.endpoint;
		expect(await requestRestart(endpoint, { message: "Continue after followup" })).toContain("Restart queued");
		try {
			await new Promise((r) => setTimeout(r, 300));
			expect(f.read().filter((r) => r.event === "shutdown")).toHaveLength(0);
		} finally {
			writeFileSync(join(f.root, "release-settled"), "");
		}
		await f.wait((r) => r.some((x) => x.event === "deferred-start"));
		try {
			await new Promise((r) => setTimeout(r, 300));
			expect(f.read().filter((r) => r.event === "shutdown")).toHaveLength(0);
		} finally {
			writeFileSync(join(f.root, "release-deferred"), "");
		}
		await f.wait((r) => r.filter((x) => x.event === "settled").length === 4);
		const receipts = f.read();
		expect(receipts.filter((r) => r.event === "prompt").map((r) => r.text)).toEqual([
			"Seed prompt",
			"Trigger settled followup",
			"Deferred settled followup",
			"[Restart continuation]\nShell handoff (not user input):\nContinue after followup",
		]);
		const originalPid = receipts.find((r) => r.event === "start")!.pid;
		expect(receipts.findIndex((r) => r.event === "shutdown")).toBeGreaterThan(
			receipts.findLastIndex((r) => r.event === "settled" && r.pid === originalPid),
		);
	});

	it.each([
		{ sessionId: "saved-session", sessionFile: "/saved/session" },
		{ sessionId: "saved-session", sessionFile: 7, workingSession: "/private/state.json" },
		{ sessionId: 7, sessionFile: "/saved/session", workingSession: "/private/state.json" },
		{ sessionId: "saved-session", sessionFile: "/saved/session", workingSession: "relative.json" },
	])("rejects incomplete or malformed handoff before session_start: %j", async (invalidHandoff) => {
		const f = fixture();
		f.start(f.extension("v1"), { invalidHandoff });
		await f.wait(() => existsSync(f.status));
		expect(readFileSync(f.status, "utf8").trim()).toBe("1");
		expect(f.screen()).toContain("Invalid restart handoff");
		expect(f.read()).toHaveLength(0);
	});

	it("keeps a fresh Pi usable when its control socket cannot initialize", async () => {
		const f = fixture();
		const tempRoot = join(f.root, "blocked-temp-root");
		writeFileSync(tempRoot, "");
		f.start(f.extension("v1"), { env: { TMPDIR: tempRoot } });
		await f.wait((r) => r.some((x) => x.event === "settled"));
		expect(f.read().find((r) => r.event === "prompt")?.endpoint).toBeUndefined();
		await expect.poll(() => f.screen(), { timeout: 5000 }).toContain("Restart control is unavailable");
		f.keys("/restart", "Enter");
		await expect.poll(() => f.screen()).toContain("Restart control is unavailable in this session");
		f.keys("/quit", "Enter");
		await f.wait(() => existsSync(f.status));
		expect(readFileSync(f.status, "utf8").trim()).toBe("0");
		expect(f.read().filter((r) => r.event === "start")).toHaveLength(1);
	});

	// PIF-222: live managed restart reloads disk settings (including deleted httpIdleTimeoutMs) and survives broken JSON.
	it(
		"reloads disk settings on managed restart and falls back cleanly on invalid disk JSON",
		checkDiskSettingsReload,
		extendedTestTimeout,
	);

	async function checkDiskSettingsReload() {
		const server = http.createServer((_request, response) => {
			const timer = setTimeout(() => response.end("ok"), 2500);
			response.on("close", () => clearTimeout(timer));
		});
		await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("Probe server did not bind");
		const probeUrl = `http://127.0.0.1:${address.port}/delayed`;

		try {
			const f = fixture();
			const settingsPath = join(f.agentDir, "settings.json");
			const socketPath = join(f.root, "working.sock");
			writeFileSync(
				settingsPath,
				JSON.stringify({
					tuiMode: "regular",
					quietStartup: true,
					experimental: { firstTimeSetup: false },
					httpIdleTimeoutMs: 80,
					retry: { maxRetries: 2, baseDelayMs: 1000 },
				}),
			);

			f.start(f.extension("v1", { probeUrl }), {
				env: { PI_WORKING_SESSION_SOCKET: socketPath },
			});
			await f.wait(
				(rows) => rows.some((row) => row.event === "settled") && rows.some((row) => row.event === "probe"),
			);
			expect(f.read().find((row) => row.event === "probe")?.outcome).toBe("UND_ERR_HEADERS_TIMEOUT");

			// Delete httpIdleTimeoutMs and update retry + shellCommandPrefix on disk before managed restart.
			writeFileSync(
				settingsPath,
				JSON.stringify({
					tuiMode: "regular",
					quietStartup: true,
					experimental: { firstTimeSetup: false },
					retry: { maxRetries: 7, baseDelayMs: 1000 },
					shellCommandPrefix: "reloaded-prefix",
				}),
			);

			const firstEndpoint = f.read().find((row) => row.event === "prompt")!.endpoint;
			expect(await requestRestart(firstEndpoint, { message: "Check refreshed disk settings" })).toContain(
				"Restart queued",
			);
			await f.wait(
				(rows) =>
					rows.filter((row) => row.event === "settled").length === 2 &&
					rows.filter((row) => row.event === "probe").length === 2,
			);
			const probesAfterRefresh = f.read().filter((row) => row.event === "probe");
			expect(probesAfterRefresh[1]?.outcome).toBe("ok");

			// Inspect the live replacement worker's working session to verify refreshed layers and effective settings.
			const acquirePath = join(f.root, "worker2.json");
			const socket = createConnection(socketPath);
			const reader = createInterface({ input: socket });
			const replies = reader[Symbol.asyncIterator]();
			try {
				socket.write(`${JSON.stringify({ action: "acquire", path: acquirePath, boundary: "settled" })}\n`);
				const grant = JSON.parse((await replies.next()).value!) as { ok: boolean; token: string };
				expect(grant.ok).toBe(true);
				const worker2State = JSON.parse(readFileSync(acquirePath, "utf8")) as {
					settings: Record<string, unknown>;
					settingsLayers: { global: Record<string, unknown> };
				};
				expect(worker2State.settings.httpIdleTimeoutMs).toBeUndefined();
				expect(worker2State.settingsLayers.global.httpIdleTimeoutMs).toBeUndefined();
				expect(worker2State.settings.retry).toEqual({ maxRetries: 7, baseDelayMs: 1000 });
				expect(worker2State.settings.shellCommandPrefix).toBe("reloaded-prefix");
				socket.write(`${JSON.stringify({ action: "release", token: grant.token })}\n`);
				expect(JSON.parse((await replies.next()).value!)).toEqual({ ok: true });
			} finally {
				socket.destroy();
				reader.close();
			}

			// Corrupt disk settings.json before a second restart; worker 3 must fall back cleanly and warn.
			writeFileSync(settingsPath, "{ invalid json");
			const secondEndpoint = f
				.read()
				.filter((row) => row.event === "prompt")
				.at(-1)!.endpoint;
			expect(await requestRestart(secondEndpoint, { message: "Check invalid disk JSON fallback" })).toContain(
				"Restart queued",
			);
			await f.wait(
				(rows) =>
					rows.filter((row) => row.event === "settled").length === 3 &&
					rows.filter((row) => row.event === "probe").length === 3,
			);
			const starts = f.read().filter((row) => row.event === "start");
			expect(starts).toHaveLength(3);
			expect(f.read().filter((row) => row.event === "probe")[2]?.outcome).toBe("ok");
			expect(f.screen()).toContain("Invalid settings file");

			f.keys("/quit", "Enter");
			await f.wait(() => existsSync(f.status));
			expect(readFileSync(f.status, "utf8").trim()).toBe("0");
		} finally {
			server.closeAllConnections();
			await new Promise<void>((done) => server.close(() => done()));
		}
	}
});
