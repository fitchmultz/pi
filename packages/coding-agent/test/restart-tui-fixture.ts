import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, onTestFinished, vi } from "vitest";
import { MANAGED_PROTOCOL_VERSION, type RestartRequest, requestRestart } from "../src/cli/restart-protocol.ts";
import type { Settings, TuiMode } from "../src/core/settings-manager.ts";

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const cli = process.env.PI_TEST_CLI ?? join(packageDir, "dist", "bundle", "cli.js");
export const hasTmux = process.platform !== "win32" && spawnSync("tmux", ["-V"], { stdio: "ignore" }).status === 0;
// Uncached Pi startup on Termux can consume most of the usual tmux test deadline.
const timeoutScale = process.platform === "android" ? 2 : 1;
export const testTimeout = 60_000 * timeoutScale;
export const extendedTestTimeout = 90_000 * timeoutScale;

export function quote(text: string): string {
	return `'${text.replaceAll("'", "'\\''")}'`;
}

interface Receipt {
	event: string;
	start?: unknown;
	pid: number;
	version?: string;
	sessionId?: string;
	sessionFile?: string;
	endpoint?: string;
	text?: string;
	messageType?: string;
	idle?: boolean;
	environment?: unknown;
	ppid?: number;
	owner?: number | null;
	accepted?: boolean;
	disposition?: string | null;
	at?: number;
	outcome?: string;
	command?: unknown;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function parseJsonObject(text: string): Record<string, unknown> {
	const parsed: unknown = JSON.parse(text);
	if (!isRecord(parsed)) {
		throw new Error("Expected JSON object");
	}
	return parsed;
}

export function requireString(record: Record<string, unknown>, key: string): string {
	const value = record[key];
	if (typeof value !== "string") {
		throw new Error(`Expected string field ${key}`);
	}
	return value;
}

export function requireNumber(record: Record<string, unknown>, key: string): number {
	const value = record[key];
	if (typeof value !== "number") {
		throw new Error(`Expected number field ${key}`);
	}
	return value;
}

function optionalString(record: Record<string, unknown>, key: string): string | undefined {
	return record[key] === undefined ? undefined : requireString(record, key);
}

function optionalNullableString(record: Record<string, unknown>, key: string): string | null | undefined {
	return record[key] === null ? null : optionalString(record, key);
}

function optionalNumber(record: Record<string, unknown>, key: string): number | undefined {
	return record[key] === undefined ? undefined : requireNumber(record, key);
}

function optionalNullableNumber(record: Record<string, unknown>, key: string): number | null | undefined {
	return record[key] === null ? null : optionalNumber(record, key);
}

function optionalBoolean(record: Record<string, unknown>, key: string): boolean | undefined {
	const value = record[key];
	if (value === undefined) {
		return undefined;
	}
	if (typeof value !== "boolean") {
		throw new Error(`Expected boolean field ${key}`);
	}
	return value;
}

function parseReceipt(line: string): Receipt {
	const record = parseJsonObject(line);
	return {
		event: requireString(record, "event"),
		pid: requireNumber(record, "pid"),
		version: optionalString(record, "version"),
		sessionId: optionalString(record, "sessionId"),
		sessionFile: optionalString(record, "sessionFile"),
		endpoint: optionalString(record, "endpoint"),
		start: record.start,
		text: optionalString(record, "text"),
		messageType: optionalString(record, "messageType"),
		idle: optionalBoolean(record, "idle"),
		environment: record.environment,
		ppid: optionalNumber(record, "ppid"),
		owner: optionalNullableNumber(record, "owner"),
		accepted: optionalBoolean(record, "accepted"),
		disposition: optionalNullableString(record, "disposition"),
		at: optionalNumber(record, "at"),
		outcome: optionalString(record, "outcome"),
		command: record.command,
	};
}

export function requireSessionFile(row: Receipt): string {
	if (row.sessionFile === undefined) {
		throw new Error("Expected receipt sessionFile");
	}
	return row.sessionFile;
}

export function requireRestartEndpoint(row: Receipt): string {
	if (row.endpoint === undefined) {
		throw new Error("Expected receipt restart endpoint");
	}
	return row.endpoint;
}

export function requireReceipt(rows: Receipt[], predicate: (row: Receipt) => boolean, description: string): Receipt {
	const found = rows.find(predicate);
	if (!found) {
		throw new Error(`Expected receipt: ${description}`);
	}
	return found;
}

async function nextLine(replies: AsyncIterator<string, unknown>): Promise<string> {
	const result = await replies.next();
	if (result.done === true) {
		throw new Error("Expected socket reply line");
	}
	return result.value;
}

export async function withSettledSnapshot<T>(
	socketPath: string,
	path: string,
	check: (grant: Record<string, unknown>) => T,
): Promise<T> {
	const socket = createConnection(socketPath);
	const reader = createInterface({ input: socket });
	const replies = reader[Symbol.asyncIterator]();
	try {
		socket.write(`${JSON.stringify({ action: "acquire", path, boundary: "settled" })}\n`);
		const grant = parseJsonObject(await nextLine(replies));
		expect(grant.ok).toBe(true);
		const token = requireString(grant, "token");
		const result = check(grant);
		socket.write(`${JSON.stringify({ action: "release", token })}\n`);
		expect(parseJsonObject(await nextLine(replies))).toEqual({ ok: true });
		return result;
	} finally {
		socket.destroy();
		reader.close();
	}
}

export function parseJournal(text: string): ReturnType<typeof parseJournalEntry>[] {
	return text.split("\n").filter(Boolean).map(parseJournalEntry);
}

function parseJournalEntry(line: string): {
	type?: string;
	customType?: string;
	content?: string;
	display?: boolean;
	origin?: unknown;
	data?: Record<string, unknown>;
	message?: { role?: string; origin?: unknown };
} {
	const record = parseJsonObject(line);
	let data: Record<string, unknown> | undefined;
	if (record.data !== undefined) {
		if (!isRecord(record.data)) {
			throw new Error("Expected journal entry data object");
		}
		data = record.data;
	}
	let message: { role?: string; origin?: unknown } | undefined;
	if (record.message !== undefined) {
		if (!isRecord(record.message)) {
			throw new Error("Expected journal entry message object");
		}
		message = { role: optionalString(record.message, "role"), origin: record.message.origin };
	}
	return {
		type: optionalString(record, "type"),
		customType: optionalString(record, "customType"),
		content: optionalString(record, "content"),
		display: optionalBoolean(record, "display"),
		origin: record.origin,
		data,
		message,
	};
}

// Per-test real terminal, private tmux socket, isolated HOME, and faux provider.
export const createRestartTui: () => RestartTuiFixture = createFixture;
export type RestartTuiFixture = ReturnType<typeof createFixture>;

function createFixture() {
	// Keep both Unix sockets inside the fixture even when TMPDIR exceeds macOS's 104-byte sun_path.
	const prefix = join(realpathSync(tmpdir()), "pi-restart-tui-");
	const androidPrefix =
		process.env.PREFIX !== undefined && process.env.PREFIX !== ""
			? process.env.PREFIX
			: resolve(dirname(process.execPath), "..");
	const shortTmp = process.platform === "android" ? join(androidPrefix, "tmp") : "/tmp";
	const root = realpathSync(
		mkdtempSync(Buffer.byteLength(`${prefix}XXXXXX/working.sock`) < 104 ? prefix : join(shortTmp, "pi-t-")),
	);
	const socket = join(root, "t.sock");
	const env = { ...process.env, TMUX: undefined, TMUX_TMPDIR: root };
	function tmux(...args: string[]) {
		return execFileSync("tmux", ["-S", socket, ...args], { env, encoding: "utf8" });
	}
	const log = join(root, "receipts.jsonl");
	const status = join(root, "exit-code");
	onTestFinished(async () => {
		try {
			const pid = findLastStartedPid(log);
			if (pid !== undefined && !existsSync(status)) {
				try {
					process.kill(pid, "SIGTERM");
				} catch (error) {
					const code = isRecord(error) && typeof error.code === "string" ? error.code : undefined;
					if (code !== "ESRCH") {
						throw error;
					}
				}
				// Continue with tmux cleanup if the worker does not exit after SIGTERM.
				await vi
					.waitFor(
						() => {
							if (!existsSync(status)) {
								throw new Error("Pi has not exited");
							}
						},
						{ timeout: 3000, interval: 25 },
					)
					.catch(() => undefined);
			}
		} finally {
			spawnSync("tmux", ["-S", socket, "kill-session", "-t", "=test"], { env, stdio: "ignore" });
			rmSync(root, { recursive: true, force: true });
		}
	});
	const home = join(root, "home");
	const agentDir = join(home, "agent");
	const cwd = join(root, "work");
	for (const path of [home, agentDir, cwd]) {
		mkdirSync(path, { recursive: true });
	}
	const settingsPath = join(agentDir, "settings.json");
	function writeSettings(settings: Settings = {}) {
		writeFileSync(
			settingsPath,
			JSON.stringify({
				tuiMode: "regular",
				quietStartup: true,
				experimental: { firstTimeSetup: false },
				...settings,
			}),
		);
	}
	writeSettings();
	function read(): Receipt[] {
		return existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map(parseReceipt) : [];
	}
	function screen(savedScreen = false) {
		const capture = savedScreen ? ["-a"] : ["-S", "-200"];
		return tmux("capture-pane", "-p", ...capture, "-t", "test");
	}
	return {
		root,
		settingsPath,
		writeSettings,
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
import { contentText, fauxProvider, fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import { Type } from 'typebox';
export default function(pi) {
 ${nested ? `appendFileSync(${JSON.stringify(log)}, JSON.stringify({event:'factory-child', pid:process.pid, version:${JSON.stringify(version)}, environment:JSON.parse(execFileSync(process.execPath,[${JSON.stringify(nested.probe)}],{encoding:'utf8'}))}) + '\\n');` : ""}
 const faux = fauxProvider();
 let queueSettledFollowup = false;
 pi.registerProvider('faux', { api: faux.api, baseUrl: faux.getModel().baseUrl, apiKey: 'faux-key', models: faux.models, streamSimple: faux.provider.streamSimple });
 const record = (event, ctx, extra = {}) => appendFileSync(${JSON.stringify(log)}, JSON.stringify({event, pid:process.pid, version:${JSON.stringify(version)}, sessionId:ctx.sessionManager.getSessionId(), sessionFile:ctx.sessionManager.getSessionFile(), endpoint:process.env.PI_RESTART_SOCKET, ...extra}) + '\\n');
 pi.registerTool({ name:'completed_work', label:'Completed work', description:'Records one completed side effect', parameters:Type.Object({}), async execute(_id,_args,signal,_update,ctx) { record('work',ctx); ${holdWork === true ? `while (!existsSync(${JSON.stringify(join(root, "release-work"))}) && !signal?.aborted) await new Promise(r=>setTimeout(r,10));` : ""} return {content:[{type:'text',text:'Completed'}],details:{}}; } });
 pi.registerCommand('admitted-work', { description:'Finish an asynchronous native command', handler:async (_args,ctx) => {
  record('admitted',ctx,{idle:ctx.isIdle()});
  while (!existsSync(${JSON.stringify(join(root, "release-command"))})) await new Promise(r=>setTimeout(r,10));
  pi.appendEntry('admitted-work',{completed:true});
  record('admitted-complete',ctx);
 } });
 pi.registerCommand('request-restart', { handler:async (args,ctx) => {
  ctx.ui.setEditorText('local draft');
  record('request',ctx,{command:await ctx.ui.runSlashCommand(args ? '/restart ' + args : '/restart'),text:ctx.ui.getEditorText()});
 } });
 pi.on('session_start', (start,ctx) => {
  ${nested ? `writeFileSync(${JSON.stringify(nested.exitPath)},'primary-owned-sentinel',{mode:0o600});` : ""}
  record('start',ctx,{start, ppid:process.ppid, owner:ctx.managedHost?.owner.pid ?? null, at:Date.now()});
  ctx.managedHost?.ready.then((accepted) => record('host-ready',ctx,{accepted, ...(accepted && {text:ctx.ui.getEditorText()})}));
  ${
		probeUrl !== undefined
			? `void fetch(${JSON.stringify(probeUrl)}).then((response) => response.text()).then((outcome) => record('probe',ctx,{outcome}), (error) => record('probe',ctx,{outcome:error?.cause?.code ?? String(error)}));`
			: ""
  }
 });
 ${
		holdDiscover === true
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
		onTerminalStop !== undefined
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
  faux.setResponses(resumed ? [(context) => {
   const input = context.messages.findLast(message => message.role === 'user');
   record('continuation-request',ctx,{text:input && contentText(input.content)});
   return fauxAssistantMessage('Continuation handled');
  }] : [
   fauxAssistantMessage([fauxToolCall('completed_work',{}), ${restartCommand !== undefined || nested !== undefined ? `fauxToolCall('bash',{command:${JSON.stringify(restartCommand ?? nested?.command)}})` : "fauxToolCall('completed_work',{})"}],{stopReason:'toolUse'}),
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
  record('settled',ctx);
 });
 pi.on('session_shutdown', async (event,ctx) => {
  ${
		holdShutdown === true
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
 ${failSave === true ? "pi.on('working_session_save', () => { throw new Error('save hook failed'); });" : ""}
}
`,
			);
			return path;
		},
		start(
			extension: string,
			options: {
				env?: Record<string, string>;
				includeSkills?: boolean;
				invalidHandoff?: unknown;
				/** Runs the real launcher with its startup deadline option instead of the bundled entry. */
				startupTimeoutMs?: number;
				tuiMode?: TuiMode;
			} = {},
		) {
			if (!existsSync(cli)) {
				throw new Error(`Build the coding-agent package first: missing ${cli}`);
			}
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
				`PATH=${process.env.PATH ?? ""}`,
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
				...(options.includeSkills === true ? [] : ["-ns"]),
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
		read,
		async queueRestart(request: RestartRequest = {}) {
			const endpoint = read().findLast((row) => row.event === "prompt")?.endpoint;
			if (endpoint === undefined) {
				throw new Error("Expected prompt receipt with a restart endpoint");
			}
			expect(await requestRestart(endpoint, request)).toContain("Restart queued");
		},
		async expectDraft(draft: string) {
			await vi.waitFor(() => expect(screen()).toContain(draft));
		},
		screen,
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
						if (predicate(read())) {
							return true;
						}
						if (existsSync(status)) {
							return false;
						}
						throw pending;
					},
					{ timeout: timeoutMs * timeoutScale, interval: 100 },
				)
				.catch((error: unknown) => {
					if (error !== pending) {
						throw error;
					}
					return false;
				});
			if (reachedState) {
				return;
			}
			throw new Error(
				`Terminal did not reach expected state:\n${screen()}\n${existsSync(log) ? readFileSync(log, "utf8") : "No receipts"}`,
			);
		},
	};
}

function findLastStartedPid(log: string): number | undefined {
	if (!existsSync(log)) {
		return undefined;
	}
	let pid: number | undefined;
	for (const line of readFileSync(log, "utf8").split("\n")) {
		if (line.trim() === "") {
			continue;
		}
		try {
			const raw: unknown = JSON.parse(line);
			if (
				isRecord(raw) &&
				raw.event === "start" &&
				typeof raw.pid === "number" &&
				Number.isInteger(raw.pid) &&
				raw.pid > 0
			) {
				pid = raw.pid;
			}
		} catch {
			// Ignore malformed receipt lines during teardown so worker cleanup still runs.
		}
	}
	return pid;
}
