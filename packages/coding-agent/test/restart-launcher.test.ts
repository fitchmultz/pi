import { ChildProcess, spawn, spawnSync } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
	getCliRuntimePath,
	getCliWorkerPath,
	getRestartArgs,
	getRestartRuntimeWorker,
	runCliLauncher,
	superviseCli,
} from "../src/cli/launcher.ts";
import { parseRestartCommand, parseRestartRequest } from "../src/cli/restart-protocol.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { resolveWorkingSession } from "../src/core/working-session.ts";
import { createHarness } from "./suite/harness.ts";

const roots: string[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	for (const root of roots.splice(0)) {
		rmSync(root, { recursive: true, force: true });
	}
});

const RETAINED = "The complete private session state was kept at:";

function captureStderr(): () => string {
	const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
	return () => error.mock.calls.map((call) => call.join(" ")).join("\n");
}

function parseJsonObject(text: string): Record<string, unknown> {
	const parsed: unknown = JSON.parse(text);
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error("Expected JSON object");
	}
	return Object.fromEntries(Object.entries(parsed));
}

function requireStringField(record: Record<string, unknown>, key: string): string {
	const value = record[key];
	if (typeof value !== "string") {
		throw new Error(`Expected string field ${key}`);
	}
	return value;
}

function optionalStringField(record: Record<string, unknown>, key: string): string | undefined {
	if (!(key in record) || record[key] === undefined) {
		return undefined;
	}
	const value = record[key];
	if (typeof value !== "string") {
		throw new Error(`Expected optional string field ${key}`);
	}
	return value;
}

function requireStringArrayField(record: Record<string, unknown>, key: string): string[] {
	const value = record[key];
	if (!Array.isArray(value) || !value.every((item): item is string => typeof item === "string")) {
		throw new Error(`Expected string array field ${key}`);
	}
	return value;
}

function parseHandoff(raw: unknown): Receipt["handoff"] {
	if (raw === undefined) {
		return undefined;
	}
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
		throw new Error("Expected handoff object");
	}
	const record = Object.fromEntries(Object.entries(raw));
	return {
		sessionId: requireStringField(record, "sessionId"),
		workingSession: requireStringField(record, "workingSession"),
		message: optionalStringField(record, "message"),
		failure: optionalStringField(record, "failure"),
		extensions: record.extensions === undefined ? undefined : requireStringArrayField(record, "extensions"),
	};
}

function parseReceipt(line: string): Receipt {
	const record = parseJsonObject(line);
	if (typeof record.pid !== "number") {
		throw new Error("Expected numeric pid in receipt");
	}
	return {
		runtime: requireStringField(record, "runtime"),
		pid: record.pid,
		args: requireStringArrayField(record, "args"),
		execArgv: requireStringArrayField(record, "execArgv"),
		compileCacheEnv: optionalStringField(record, "compileCacheEnv"),
		compileCacheDir: optionalStringField(record, "compileCacheDir"),
		managedInvocation: optionalStringField(record, "managedInvocation"),
		managedWorker: optionalStringField(record, "managedWorker"),
		handoff: parseHandoff(record.handoff),
	};
}

function requireWorkingSessionPath(session: { workingSession?: string }): string {
	if (session.workingSession === undefined) {
		throw new Error("Expected workingSession path");
	}
	return session.workingSession;
}

interface Receipt {
	runtime: string;
	pid: number;
	args: string[];
	execArgv: string[];
	compileCacheEnv?: string;
	compileCacheDir?: string;
	managedInvocation?: string;
	managedWorker?: string;
	handoff?: { sessionId: string; workingSession: string; message?: string; failure?: string; extensions?: string[] };
}

async function fixture() {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-launcher-")));
	roots.push(root);
	const log = join(root, "launches.jsonl");
	const selector = join(root, "pi");
	const request = { message: "Continue once", extensions: [join(root, "v2.ts")] };
	const h = await createHarness({ sessionManager: SessionManager.create(root, join(root, "sessions")) });
	const hold = await h.session.acquireWorkingSession({ entries: "inline" });
	const state = JSON.stringify(hold.state);
	await hold.release();
	const defaultArtifact = join(root, "restart-state.json");
	if (hold.state.sessionFile === undefined) {
		throw new Error("Expected working session file");
	}
	const session: { sessionId: string; sessionFile: string; workingSession?: string } = {
		sessionId: hold.state.header.id,
		sessionFile: hold.state.sessionFile,
		workingSession: defaultArtifact,
	};
	h.cleanup();
	return {
		root,
		state,
		selector,
		request,
		session,
		release(name: string, body: string) {
			const runtime = join(root, name);
			const bundle = join(runtime, "dist", "bundle");
			mkdirSync(bundle, { recursive: true });
			writeFileSync(join(bundle, "cli.js"), "");
			writeFileSync(
				join(bundle, "cli-worker.js"),
				`
import { appendFileSync, existsSync, unlinkSync, symlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { getCompileCacheDir } from 'node:module';
const handoff = process.env.PI_RESTART_HANDOFF ? JSON.parse(process.env.PI_RESTART_HANDOFF) : undefined;
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ runtime: ${JSON.stringify(name)}, pid: process.pid, args: process.argv.slice(2), execArgv: process.execArgv, compileCacheEnv: process.env.NODE_COMPILE_CACHE, compileCacheDir: getCompileCacheDir(), managedInvocation: process.env.PI_MANAGED_INVOCATION, managedWorker: process.env.PI_MANAGED_WORKER, handoff }) + '\\n');
const select = (name) => { if (existsSync(${JSON.stringify(selector)})) unlinkSync(${JSON.stringify(selector)}); symlinkSync(${JSON.stringify(root)} + '/' + name + '/dist/bundle/cli.js', ${JSON.stringify(selector)}); };
const session = ${JSON.stringify(session)};
${session.workingSession === defaultArtifact ? "session.workingSession += '-' + process.pid;" : ""}
const restart = (request = ${JSON.stringify(request)}) => process.send({ type: 'pi:ready' }, () => {
 ${session.workingSession === defaultArtifact ? `writeFileSync(session.workingSession, ${JSON.stringify(state)}, {mode:0o600});` : ""}
 process.send({ type: 'pi:restart', request, session }, () => process.exit(0));
});
const ready = () => process.send({ type: 'pi:ready' }, () => process.exit(0));
${body}
`,
			);
			return runtime;
		},
		select(runtime: string) {
			if (readable(selector)) {
				unlinkSync(selector);
			}
			symlinkSync(join(runtime, "dist", "bundle", "cli.js"), selector);
		},
		read(): Receipt[] {
			return readFileSync(log, "utf8")
				.trim()
				.split("\n")
				.map((line) => parseReceipt(line));
		},
		async run(runtime: string, startupTimeoutMs = 3000) {
			return superviseCli(
				getRestartRuntimeWorker(runtime),
				["--continue", "--offline", "-e", join(root, "v1.ts"), "completed startup prompt", "@completed.txt"],
				{ invocationPath: selector, startupTimeoutMs, execArgv: [] },
			);
		},
	};
}
function readable(path: string): boolean {
	try {
		readFileSync(path);
		return true;
	} catch {
		return false;
	}
}

// fixture.run calls superviseCli in this Vitest process, so its deadline and kill timers use this clock.
// Only the workers are subprocesses. Their numeric IPC messages advance the clock in order with startup events.
function useLauncherClock() {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	const children = channel("child_process");
	const observe = (event: unknown) => {
		if (
			event === null ||
			typeof event !== "object" ||
			!("process" in event) ||
			!(event.process instanceof ChildProcess)
		) {
			return;
		}
		const child = event.process;
		child.on("message", (message) => {
			if (typeof message !== "number") {
				return;
			}
			vi.advanceTimersByTime(message);
			if (child.connected) {
				child.send(message, () => undefined);
			}
		});
	};
	children.subscribe(observe);
	return () => {
		children.unsubscribe(observe);
		vi.useRealTimers();
	};
}

describe("managed restart launcher", () => {
	async function runAttestationScenario(
		scenario: "complete" | "metadata" | "crash" | "stale-worker" | "missing" | "replaced" | "corrupt",
	) {
		const f = await fixture();
		const exitPath = join(f.root, "exit.json");
		writeFileSync(exitPath, "stale previous launch", { mode: 0o600 });
		const complete = `
const statePath = process.env.PI_WORKING_SESSION_EXIT_PATH + '.state';
writeFileSync(statePath, ${JSON.stringify(f.state)}, {mode:0o600});
const receipt = {path:statePath,digest:${scenario === "corrupt" ? "'0'.repeat(64)" : `createHash('sha256').update(${JSON.stringify(f.state)}).digest('hex')`},sessionId:${JSON.stringify(f.session.sessionId)},pid:process.pid,worker:${scenario === "stale-worker" ? "'previous-worker'" : "process.env.PI_WORKING_SESSION_WORKER"},launch:process.env.PI_WORKING_SESSION_LAUNCH};
await new Promise(resolve => process.send({type:'pi:completed',completed:receipt}, resolve));
`;
		const body =
			scenario === "missing"
				? "ready();"
				: `
${scenario === "metadata" ? "" : "await new Promise(resolve => process.send({type:'pi:ready'}, resolve));"}
${complete}
${scenario === "replaced" ? "select('B'); restart();" : `process.exit(${scenario === "crash" ? 17 : 0});`}
`;
		const a = f.release("A", body);
		if (scenario === "replaced") {
			f.release("B", "ready();");
		}
		f.select(a);
		const result = superviseCli(getRestartRuntimeWorker(a), [], {
			invocationPath: f.selector,
			execArgv: [],
			env: { ...process.env, PI_WORKING_SESSION_EXIT_PATH: exitPath },
		});
		return { f, exitPath, result };
	}

	it("attests a complete, ready, fully finalized last worker", async () => {
		const { f, exitPath, result } = await runAttestationScenario("complete");
		expect(await result).toBe(0);
		expect(existsSync(exitPath)).toBe(true);
		const receipt = parseJsonObject(readFileSync(exitPath, "utf8"));
		expect(receipt).toMatchObject({
			version: 1,
			path: `${exitPath}.state`,
			sessionId: f.session.sessionId,
			launcherPid: process.pid,
		});
		expect(receipt.worker).toBeTypeOf("string");
		expect(receipt.launcher).toBe(receipt.launch);
	});

	it("rejects corrupt exit attestation receipts", async () => {
		const { exitPath, result } = await runAttestationScenario("corrupt");
		await expect(result).rejects.toThrow("artifact mismatch");
		expect(existsSync(exitPath)).toBe(false);
	});

	it.each(["metadata", "crash", "stale-worker", "missing", "replaced"] as const)(
		"omits exit attestation for non-finalized worker scenario: %s",
		async (scenario) => {
			const { exitPath, result } = await runAttestationScenario(scenario);
			expect(await result).toBe(scenario === "crash" ? 17 : 0);
			expect(existsSync(exitPath)).toBe(false);
		},
	);

	it.each([
		[false, false],
		[false, true],
		[true, false],
		[true, true],
	])(
		"retires only launcher-owned native restart state after successful readiness; rollback=%s, nativeDirectory=%s",
		async (rollback, nativeDirectory) => {
			const f = await fixture();
			const directory = nativeDirectory ? mkdtempSync(join(f.root, "pi-restart-state-")) : f.root;
			const artifact = join(directory, nativeDirectory ? "working-session.json" : "restart-private.json");
			const observed = join(f.root, "artifact-at-ready");
			writeFileSync(artifact, f.state, { mode: 0o600 });
			f.session.workingSession = artifact;
			const record = `writeFileSync(${JSON.stringify(observed)}, String(existsSync(${JSON.stringify(artifact)})));`;
			const a = f.release("A", `if (!handoff) { select('B'); restart(); } else { ${record} ready(); }`);
			f.release("B", rollback ? "process.exit(17);" : `${record} ready();`);
			f.select(a);
			const stderr = captureStderr();
			expect(await f.run(a)).toBe(0);
			expect(readFileSync(observed, "utf8")).toBe("true");
			expect(existsSync(artifact)).toBe(!nativeDirectory);
			expect(existsSync(directory)).toBe(!nativeDirectory);
			expect(stderr()).not.toContain(RETAINED);
			const direct = join(f.root, "user-supplied.json");
			writeFileSync(direct, "user restore authority", { mode: 0o600 });
			const runtime = f.release("direct", "ready();");
			expect(
				await superviseCli(getRestartRuntimeWorker(runtime), ["--working-session", direct], { execArgv: [] }),
			).toBe(0);
			expect(readFileSync(direct, "utf8")).toBe("user restore authority");
		},
	);

	it("never deletes a private user-supplied working-session path sent by a restart", async () => {
		const f = await fixture();
		const artifact = join(f.root, "user-supplied-private.json");
		writeFileSync(artifact, f.state, { mode: 0o600 });
		f.session.workingSession = artifact;
		const runtime = f.release("A", "if (!handoff) restart({}); else ready();");
		expect(await superviseCli(getRestartRuntimeWorker(runtime), [], { execArgv: [] })).toBe(0);
		expect(readFileSync(artifact, "utf8")).toBe(f.state);
	});

	it.each(
		(["SIGINT", "SIGHUP", "SIGTERM"] as const).flatMap((signal) =>
			(["group", "pid"] as const)
				.filter((target) => !(signal === "SIGTERM" && target === "group"))
				.map((target) => ({ signal, target })),
		),
	)(
		"allows a worker to close gracefully after $target $signal without duplicate delivery",
		async ({ signal, target }) => {
			const f = await fixture();
			const runtime = f.release(
				"A",
				`
process.once(${JSON.stringify(signal)}, () => {
 console.log('Signal handled once');
 setTimeout(() => { console.log('Graceful close done'); process.exit(0); }, 150);
});
process.send({type:'pi:ready'}, () => console.log('Worker ready'));
setInterval(() => {}, 1000);
`,
			);
			const parent = join(f.root, "parent.mjs");
			writeFileSync(
				parent,
				`
import { superviseCli } from ${JSON.stringify(new URL("../src/cli/launcher.ts", import.meta.url).href)};
process.exitCode = await superviseCli(${JSON.stringify(getRestartRuntimeWorker(runtime))}, [], {execArgv:[]});
`,
			);
			const child = spawn(process.execPath, [parent], { detached: true, stdio: ["ignore", "pipe", "pipe"] });
			let output = "";
			child.stdout.on("data", (chunk: Buffer) => {
				output += chunk.toString();
			});
			child.stderr.on("data", (chunk: Buffer) => {
				output += chunk.toString();
			});
			const exited = new Promise<number | null>((resolveExit, reject) => {
				child.once("error", reject);
				child.once("close", (code) => resolveExit(code));
			});
			const childPid = child.pid;
			if (childPid === undefined) {
				throw new Error("Expected child pid");
			}
			try {
				await expect.poll(() => output, { timeout: 5000 }).toContain("Worker ready");
				process.kill(target === "pid" ? childPid : -childPid, signal);
				expect(await exited).toBe(0);
				expect(output).toContain("Graceful close done");
				expect(output.split("Signal handled once")).toHaveLength(2);
				expect(f.read()).toHaveLength(1);
			} finally {
				try {
					process.kill(-childPid, "SIGKILL");
				} catch (error) {
					const code =
						error !== null && typeof error === "object" && "code" in error && typeof error.code === "string"
							? error.code
							: undefined;
					if (code !== "ESRCH") {
						console.error(error);
					}
				}
			}
		},
	);
	it.each(["journal-only", "missing", "nonprivate"])(
		"does not adopt restart or cleanup ownership for %s state",
		async (invalid) => {
			const f = await fixture();
			const artifact = join(f.root, "not-launcher-owned.json");
			if (invalid !== "missing") {
				writeFileSync(artifact, f.state, { mode: invalid === "nonprivate" ? 0o644 : 0o600 });
			}
			f.session.workingSession = invalid === "journal-only" ? undefined : artifact;
			const runtime = f.release("A", "if (!handoff) restart({}); else ready();");
			expect(await superviseCli(getRestartRuntimeWorker(runtime), [], { execArgv: [] })).toBe(0);
			const remainingContent = existsSync(artifact) ? readFileSync(artifact, "utf8") : undefined;
			expect(remainingContent).toBe(invalid === "missing" ? undefined : f.state);
			expect(f.read()).toHaveLength(1);
		},
	);
	it("retains parsed options without replaying startup text, session selection, or the launch model", () => {
		expect(
			getRestartArgs(
				[
					"--session",
					"old",
					"--session-id",
					"id",
					"--fork",
					"file",
					"-n",
					"name",
					"--model",
					"faux/faux-1",
					"--provider",
					"faux",
					"--thinking",
					"high",
					"--custom",
					"flag value",
					"-e",
					"old.ts",
					"@file",
					"prompt",
					"--",
					"--not-an-option",
				],
				["/new.ts"],
			),
		).toEqual(["--custom", "flag value", "-e", "/new.ts"]);
		// A runtime API key applies to the launch model, so that model is kept.
		expect(getRestartArgs(["--api-key", "key", "--model", "faux/faux-1", "--thinking", "high"])).toEqual([
			"--api-key",
			"key",
			"--model",
			"faux/faux-1",
		]);
	});
	it("validates requests and resolves local paths, preserving builtin extension names", () => {
		expect(
			parseRestartCommand(
				["--message", "continue", "-e", "v2.ts", "-e", "builtin:mcp", "--runtime", "candidate"],
				"/work",
			),
		).toEqual({ message: "continue", extensions: ["/work/v2.ts", "builtin:mcp"], runtime: "/work/candidate" });
		for (const [value, expectedMessage] of [
			[{ runtime: "relative" }, "absolute package directory"],
			[{ extensions: [1] }, "absolute local paths"],
			[{ checkpointTransform: "/script" }, "Unknown restart option"],
			[{ message: "x".repeat(8193) }, "at most 8192 characters"],
		] as const) {
			expect(() => parseRestartRequest(value)).toThrow(expectedMessage);
		}
		expect(() => parseRestartCommand(["--message"], "/work")).toThrow("Missing value");
	});
	it.each([
		{ args: ["restart"] },
		{ args: ["restart", "--message", "--agent-dir"] },
		{ args: ["--agent-dir", "/tmp/profile", "restart", "--message", "--agent-dir"] },
	])("rejects client requests outside a managed session: $args", async ({ args }) => {
		const previous = process.env.PI_RESTART_SOCKET;
		delete process.env.PI_RESTART_SOCKET;
		try {
			await expect(runCliLauncher(args, "unused")).rejects.toThrow("managed interactive Pi");
		} finally {
			if (previous !== undefined) {
				process.env.PI_RESTART_SOCKET = previous;
			}
		}
	});
	it("shows restart help when --agent-dir precedes the command", async () => {
		const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
		expect(await runCliLauncher(["--agent-dir", "/tmp/profile", "restart", "--help"], "unused")).toBe(0);
		expect(log).toHaveBeenCalledWith(expect.stringContaining("Usage: pi restart"));
	});
	it.each(["@profile", "/tmp/profile"])("keeps the agent directory %s on the replacement worker", async (profile) => {
		const f = await fixture();
		const runtime = f.release("A", "if (!handoff) restart({}); else ready();");
		expect(await superviseCli(getRestartRuntimeWorker(runtime), ["--agent-dir", profile], { execArgv: [] })).toBe(0);
		const [initial, replacement] = f.read();
		expect(replacement.args).toEqual([
			"--agent-dir",
			profile,
			"--working-session",
			`${requireWorkingSessionPath(f.session)}-${initial.pid}`,
		]);
	});
	it("re-resolves a moved invocation symlink and replaces -e without replay", async () => {
		const f = await fixture();
		const a = f.release("A", 'if (!handoff) { select("B"); restart(); } else ready();');
		f.release("B", "ready();");
		f.select(a);
		expect(await f.run(a)).toBe(0);
		const receipts = f.read();
		expect(receipts.map((r) => r.runtime)).toEqual(["A", "B"]);
		expect(receipts[1].handoff).toMatchObject({ sessionId: f.session.sessionId, message: "Continue once" });
		expect(receipts[1].args).toEqual([
			"--offline",
			"-e",
			f.request.extensions[0],
			"--working-session",
			`${requireWorkingSessionPath(f.session)}-${receipts[0].pid}`,
		]);
	});
	it("pins an explicit runtime across subsequent ordinary restarts", async () => {
		const f = await fixture();
		const b = f.release(
			"B",
			`if (!existsSync(${JSON.stringify(join(f.root, "once"))})) { writeFileSync(${JSON.stringify(join(f.root, "once"))}, ''); select('C'); restart({}); } else ready();`,
		);
		const a = f.release("A", `if (!handoff) restart({ runtime: ${JSON.stringify(b)} }); else ready();`);
		f.release("C", "ready();");
		f.select(a);
		expect(await f.run(a)).toBe(0);
		expect(f.read().map((r) => r.runtime)).toEqual(["A", "B", "B"]);
		expect(f.read()[2].args).toContain(join(f.root, "v1.ts"));
	});
	it("keeps the previous extensions when the updated runtime cannot be selected", async () => {
		const f = await fixture();
		const request = { ...f.request, runtime: join(f.root, "vanished") };
		const a = f.release("A", `if (!handoff) restart(${JSON.stringify(request)}); else ready();`);
		f.select(a);
		expect(await f.run(a)).toBe(0);
		const receipts = f.read();
		expect(receipts.map((receipt) => receipt.runtime)).toEqual(["A", "A"]);
		expect(receipts[1].args).toContain(join(f.root, "v1.ts"));
		expect(receipts[1].handoff?.extensions).toBeUndefined();
		expect(receipts[1].handoff?.failure).toContain("Could not select the updated runtime");
	});
	it.each([
		"process.exit(17);",
		"process.exit(0);",
		"process.send(3000); setInterval(() => {}, 1000);",
		"process.on('SIGTERM', () => process.send({type:'pi:ready'}, () => process.exit(17))); process.send(3000); setInterval(() => {}, 1000);",
		// Ignoring SIGTERM at the deadline ends in SIGKILL after the grace period, then the one rollback.
		"process.on('SIGTERM', () => process.send(2000)); process.send(3000); setInterval(() => {}, 1000);",
	])(
		"rolls back unready candidate once: %s",
		async (body) => {
			const f = await fixture();
			onTestFinished(useLauncherClock());
			const a = f.release("A", 'if (!handoff) { select("B"); restart(); } else ready();');
			f.release("B", body);
			f.select(a);
			expect(await f.run(a)).toBe(0);
			const receipts = f.read();
			expect(receipts.map((r) => r.runtime)).toEqual(["A", "B", "A"]);
			expect(receipts[2].args).toContain(join(f.root, "v1.ts"));
			expect(receipts[2].args).not.toContain(f.request.extensions[0]);
			expect(receipts[2].handoff).toMatchObject({
				sessionId: f.session.sessionId,
				message: "Continue once",
			});
			expect(receipts[2].handoff?.failure).toBeTypeOf("string");
			expect(receipts[2].handoff?.failure?.includes("within 3 seconds") ?? false).toBe(body.includes("setInterval"));
		},
		10_000,
	);
	it.each([true, false])(
		"extends the restart deadline only on forward progress (advances: %s)",
		async (advances) => {
			const f = await fixture();
			onTestFinished(useLauncherClock());
			const a = f.release("A", 'if (!handoff) { select("B"); restart(); } else ready();');
			f.release(
				"B",
				`const report = stage => process.send({type: "pi:startup", stage});
report("starting the terminal");
process.send(1750);
report("starting the terminal");
report("reading the saved session");
report("unknown");
if (${advances}) report("rendering the transcript");
process.send(1750);
ready();`,
			);
			f.select(a);
			expect(await f.run(a)).toBe(0);
			expect(f.read().map((r) => r.runtime)).toEqual(advances ? ["A", "B"] : ["A", "B", "A"]);
			expect(f.read().at(-1)?.handoff?.failure?.includes("Last startup step: starting the terminal.") ?? false).toBe(
				!advances,
			);
		},
		10_000,
	);
	it.each([true, false])(
		"extends the restart deadline on strictly increasing intra-stage pi:startup-progress only (advances: %s)",
		async (advances) => {
			const f = await fixture();
			onTestFinished(useLauncherClock());
			const a = f.release("A", 'if (!handoff) { select("B"); restart(); } else ready();');
			f.release(
				"B",
				`const reportStage = stage => process.send({type: "pi:startup", stage});
const reportProgress = (stage, completed) => process.send({type: "pi:startup-progress", stage, completed});
reportStage("reading the saved session");
process.send(1750);
reportProgress("reading the saved session", 0);
reportProgress("reading the saved session", -5);
reportProgress("unknown", 100);
if (${advances}) {
	reportProgress("reading the saved session", 1024);
	process.send(1750);
	reportProgress("reading the saved session", 2048);
	process.send(1750);
	ready();
} else {
	reportProgress("reading the saved session", 1024);
	process.send(1750);
	// Repeated or regressing progress must NOT refresh the stall timer.
	reportProgress("reading the saved session", 1024);
	reportProgress("reading the saved session", 512);
	process.send(1750);
	ready();
}`,
			);
			f.select(a);
			expect(await f.run(a)).toBe(0);
			expect(f.read().map((r) => r.runtime)).toEqual(advances ? ["A", "B"] : ["A", "B", "A"]);
			expect(
				f
					.read()
					.at(-1)
					?.handoff?.failure?.includes(
						"made no startup progress within 3 seconds. Last startup step: reading the saved session.",
					) ?? false,
			).toBe(!advances);
		},
		10_000,
	);
	// fitchmultz/pi#236
	it("stops if the exact previous worker also fails and keeps the complete handoff for recovery", async () => {
		const f = await fixture();
		const directory = mkdtempSync(join(f.root, "pi-restart-state-"));
		const artifact = join(directory, "working-session.json");
		writeFileSync(artifact, f.state, { mode: 0o600 });
		f.session.workingSession = artifact;
		const a = f.release(
			"A",
			`if (!handoff) { select("B"); restart(); }
else process.send({type: "pi:startup", stage: "reading the saved session"}, () => process.exit(23));`,
		);
		f.release("B", `process.send({type: "pi:startup", stage: "starting the terminal"}, () => process.exit(17));`);
		f.select(a);
		const stderr = captureStderr();
		expect(await f.run(a)).toBe(23);
		expect(f.read().map((r) => r.runtime)).toEqual(["A", "B", "A"]);
		expect(readFileSync(artifact, "utf8")).toBe(f.state);
		expect(stderr()).toContain("Updated Pi exited before becoming ready. Last startup step: starting the terminal.");
		expect(stderr()).toContain(
			"Previous Pi exited before becoming ready. Last startup step: reading the saved session.",
		);
		expect(stderr()).toContain(`${RETAINED}\n${artifact}\n`);
		expect(stderr()).toContain(`pi --working-session "${artifact}"`);
		expect(resolveWorkingSession(artifact)?.header.id).toBe(f.session.sessionId);

		// After the cause is fixed, an explicit launch consumes the exact retained state and leaves it untouched.
		const repaired = f.release("repaired", "ready();");
		expect(
			await superviseCli(getRestartRuntimeWorker(repaired), ["--working-session", artifact], { execArgv: [] }),
		).toBe(0);
		expect(f.read().at(-1)).toMatchObject({ runtime: "repaired", args: ["--working-session", artifact] });
		expect(readFileSync(artifact, "utf8")).toBe(f.state);
	});
	it("does not keep the handoff when the user stops a failing restart", async () => {
		const f = await fixture();
		const directory = mkdtempSync(join(f.root, "pi-restart-state-"));
		const artifact = join(directory, "working-session.json");
		writeFileSync(artifact, f.state, { mode: 0o600 });
		f.session.workingSession = artifact;
		const a = f.release("A", 'if (!handoff) { select("B"); restart(); } else process.exit(23);');
		f.release("B", "process.kill(process.ppid, 'SIGTERM'); setInterval(() => {}, 1000);");
		f.select(a);
		const parent = join(f.root, "parent.mjs");
		writeFileSync(
			parent,
			`
import { superviseCli } from ${JSON.stringify(new URL("../src/cli/launcher.ts", import.meta.url).href)};
process.exitCode = await superviseCli(${JSON.stringify(getRestartRuntimeWorker(a))}, [], {invocationPath:${JSON.stringify(f.selector)}, execArgv:[]});
`,
		);
		const child = spawn(process.execPath, [parent], { stdio: ["ignore", "pipe", "pipe"] });
		let output = "";
		child.stderr.on("data", (chunk: Buffer) => {
			output += chunk.toString();
		});
		const code = await new Promise<number | null>((resolveExit, reject) => {
			child.once("error", reject);
			child.once("close", resolveExit);
		});
		expect(code).toBe(143);
		expect(f.read().map((r) => r.runtime)).toEqual(["A", "B"]);
		expect(existsSync(artifact)).toBe(false);
		expect(existsSync(directory)).toBe(false);
		expect(output).not.toContain(RETAINED);
	});
	it("does not roll back or replay after readiness", async () => {
		const f = await fixture();
		onTestFinished(useLauncherClock());
		const a = f.release("A", 'if (!handoff) { select("B"); restart(); } else ready();');
		f.release(
			"B",
			`process.on("message", m => { if (m === 3500) process.exit(17); });
process.send({type:"pi:ready"});
process.send(3500);`,
		);
		f.select(a);
		expect(await f.run(a)).toBe(17);
		expect(f.read().map((r) => r.runtime)).toEqual(["A", "B"]);
	});
	it("acknowledges readiness only to workers it advertised the protocol to", async () => {
		const f = await fixture();
		const observed = join(f.root, "accepted");
		const runtime = f.release(
			"A",
			`process.on('message', (m) => { if (m.type === 'pi:accepted') { writeFileSync(${JSON.stringify(observed)}, process.env.PI_MANAGED_PROTOCOL ?? 'missing'); process.exit(0); } });
process.send({ type: 'pi:ready' });`,
		);
		expect(await superviseCli(getRestartRuntimeWorker(runtime), [], { execArgv: [] })).toBe(0);
		expect(readFileSync(observed, "utf8")).toBe("1");
	});
	it.each([
		{ body: "process.send({ type: 'pi:exit' }, () => process.exit(0));", startupTimeoutMs: 3000 },
		// The SIGTERM proves the startup deadline fired first; the declared exit then outlasts the kill grace.
		{
			body: `process.on("message", m => { if (m === 2500) process.exit(0); });
process.on("SIGTERM", () => {
  process.send({type: "pi:exit"});
  process.send(2500);
});
process.send(1000);`,
			startupTimeoutMs: 1000,
		},
	])(
		"treats an unready replacement's declared exit as final, not a failed start: $body",
		async ({ body, startupTimeoutMs }) => {
			const f = await fixture();
			onTestFinished(useLauncherClock());
			const directory = mkdtempSync(join(f.root, "pi-restart-state-"));
			const artifact = join(directory, "working-session.json");
			writeFileSync(artifact, f.state, { mode: 0o600 });
			f.session.workingSession = artifact;
			const a = f.release("A", 'if (!handoff) { select("B"); restart(); } else ready();');
			f.release("B", body);
			f.select(a);
			const stderr = captureStderr();
			expect(await f.run(a, startupTimeoutMs)).toBe(0);
			expect(f.read().map((r) => r.runtime)).toEqual(["A", "B"]);
			expect(existsSync(directory)).toBe(false);
			expect(stderr()).not.toContain(RETAINED);
		},
	);
	it("normal exit never replaces a worker, with or without readiness", async () => {
		for (const body of ["ready();", "process.exit(0);"]) {
			const f = await fixture();
			const a = f.release("A", body);
			f.select(a);
			expect(await f.run(a)).toBe(0);
			expect(f.read()).toHaveLength(1);
		}
	});
	it("caps worker V8 semi-space size at 8 MiB unless configured in execArgv or NODE_OPTIONS", async () => {
		const f = await fixture();
		const runtime = f.release("A", "ready();");
		const worker = getRestartRuntimeWorker(runtime);

		expect(await superviseCli(worker, [], { execArgv: [], env: { ...process.env, NODE_OPTIONS: "" } })).toBe(0);
		expect(
			await superviseCli(worker, [], {
				execArgv: ["--max-semi-space-size=16"],
				env: { ...process.env, NODE_OPTIONS: "" },
			}),
		).toBe(0);
		expect(
			await superviseCli(worker, [], {
				execArgv: ["--max_semi_space_size=24"],
				env: { ...process.env, NODE_OPTIONS: "" },
			}),
		).toBe(0);
		expect(
			await superviseCli(worker, [], {
				execArgv: [],
				env: { ...process.env, NODE_OPTIONS: "--max-semi-space-size=32" },
			}),
		).toBe(0);
		expect(
			await superviseCli(worker, [], {
				execArgv: [],
				env: { ...process.env, NODE_OPTIONS: '"--max_semi_space_size=64"' },
			}),
		).toBe(0);

		const receipts = f.read();
		expect(receipts[0]?.execArgv).toEqual(["--max-semi-space-size=8"]);
		expect(receipts[1]?.execArgv).toEqual(["--max-semi-space-size=16"]);
		expect(receipts[2]?.execArgv).toEqual(["--max_semi_space_size=24"]);
		expect(receipts[3]?.execArgv).toEqual([]);
		expect(receipts[4]?.execArgv).toEqual([]);
	});
	it("passes only caller-supplied compile cache settings to workers, including on restart", async () => {
		const f = await fixture();
		const a = f.release("A", 'if (!handoff) { select("B"); restart(); } else ready();');
		const b = f.release("B", "ready();");
		const single = f.release("single", "ready();");
		f.select(a);

		// Run each fixture as the runtime behind the actual bundled worker bootstrap.
		for (const runtime of [a, b, single]) {
			const worker = getRestartRuntimeWorker(runtime);
			copyFileSync(worker, join(dirname(worker), "cli-runtime.js"));
			copyFileSync(new URL("../dist/bundle/cli-worker.js", import.meta.url), worker);
		}
		const cleanEnv: NodeJS.ProcessEnv = { ...process.env, TMPDIR: f.root, TMP: f.root, TEMP: f.root };
		delete cleanEnv.NODE_COMPILE_CACHE;
		delete cleanEnv.NODE_DISABLE_COMPILE_CACHE;
		const customCacheDir = join(f.root, "custom-compile-cache");

		expect(
			await superviseCli(getRestartRuntimeWorker(a), [], {
				invocationPath: f.selector,
				execArgv: [],
				env: cleanEnv,
			}),
		).toBe(0);
		expect(
			await superviseCli(getRestartRuntimeWorker(single), [], {
				execArgv: [],
				env: { ...cleanEnv, NODE_COMPILE_CACHE: customCacheDir },
			}),
		).toBe(0);
		expect(
			await superviseCli(getRestartRuntimeWorker(single), [], {
				execArgv: [],
				env: { ...cleanEnv, NODE_DISABLE_COMPILE_CACHE: "1" },
			}),
		).toBe(0);
		expect(
			await superviseCli(getRestartRuntimeWorker(single), [], {
				execArgv: [],
				env: { ...cleanEnv, NODE_DISABLE_COMPILE_CACHE: "" },
			}),
		).toBe(0);

		const receipts = f.read();
		expect(receipts).toHaveLength(5);
		expect(receipts.slice(0, 2).map((receipt) => receipt.runtime)).toEqual(["A", "B"]);
		for (const receipt of [receipts[0], receipts[1]]) {
			expect(receipt.compileCacheEnv).toBeUndefined();
			expect(receipt.compileCacheDir).toBeTypeOf("string");
			if (receipt.compileCacheDir === undefined) {
				throw new Error("Expected compileCacheDir");
			}
			expect(dirname(receipt.compileCacheDir)).toBe(join(f.root, "node-compile-cache"));
		}
		expect(receipts[1].compileCacheDir).toBe(receipts[0].compileCacheDir);
		// Explicit caller NODE_COMPILE_CACHE is preserved untouched.
		expect(receipts[2]?.compileCacheEnv).toBe(customCacheDir);
		expect(receipts[2]?.compileCacheDir).toBeTypeOf("string");
		if (receipts[2]?.compileCacheDir === undefined) {
			throw new Error("Expected custom compileCacheDir");
		}
		expect(dirname(receipts[2].compileCacheDir)).toBe(customCacheDir);
		// Explicit NODE_DISABLE_COMPILE_CACHE (including empty string) disables compile cache in the worker.
		for (const receipt of [receipts[3], receipts[4]]) {
			expect(receipt.compileCacheEnv).toBeUndefined();
			expect(receipt.compileCacheDir).toBeUndefined();
		}
	});
	it.each(["src/cli-launcher.ts", "dist/cli-launcher.js", "dist/bundle/cli.js"])(
		"%s caches the worker runtime without enabling caching for child commands",
		(launcher) => {
			const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-compile-cache-")));
			roots.push(root);
			const probe = join(root, "probe.mjs");
			const report = join(root, "report.json");
			writeFileSync(
				probe,
				`
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { getCompileCacheDir } from 'node:module';
export default function () {
  const child = execFileSync(process.execPath, ['-p', 'require("node:module").getCompileCacheDir()'], { encoding: 'utf8' });
  writeFileSync(${JSON.stringify(report)}, JSON.stringify({ worker: getCompileCacheDir(), child: child.trim() }));
}
`,
			);
			const env: NodeJS.ProcessEnv = {
				...process.env,
				TMPDIR: root,
				TMP: root,
				TEMP: root,
				PI_CODING_AGENT_DIR: root,
			};
			delete env.NODE_COMPILE_CACHE;
			delete env.NODE_DISABLE_COMPILE_CACHE;
			const cli = fileURLToPath(new URL(`../${launcher}`, import.meta.url));
			const args = [cli, "--offline", "--mode", "rpc", "--no-session", "-ne", "-e", probe];
			if (launcher.endsWith(".ts")) {
				args.unshift("--import", new URL("../src/experimental/source-resolver.ts", import.meta.url).href);
			}
			const result = spawnSync(process.execPath, args, {
				cwd: root,
				env,
				encoding: "utf8",
				input: "",
				timeout: 30_000,
			});
			expect(result.status, result.stderr).toBe(0);
			const parsedReport = parseJsonObject(readFileSync(report, "utf8"));
			const worker = requireStringField(parsedReport, "worker");
			const child = requireStringField(parsedReport, "child");
			expect(dirname(worker)).toBe(join(root, "node-compile-cache"));
			expect(child).toBe("undefined");
		},
		30_000,
	);
	it("preserves the committed launcher exit code when terminal hangup delivers SIGHUP during exit teardown", async () => {
		const f = await fixture();
		const a = f.release("A", "ready();");
		const entry = join(f.root, "entry.mjs");
		writeFileSync(
			entry,
			`
process.on("exit", () => {
	process.kill(process.pid, "SIGHUP");
});
process.argv = [process.execPath, ${JSON.stringify(join(a, "dist", "bundle", "cli.js"))}];
await import(${JSON.stringify(new URL("../src/cli-launcher.ts", import.meta.url).href)});
`,
		);
		const child = spawn(process.execPath, [entry], { stdio: "ignore" });
		const outcome = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
			(resolveOutcome, reject) => {
				child.once("error", reject);
				child.once("exit", (code, signal) => resolveOutcome({ code, signal }));
			},
		);
		expect(outcome).toEqual({ code: 0, signal: null });
	});

	it("passes managed invocation and worker env vars on unpinned launches and omits them when pinned via --runtime", async () => {
		const f = await fixture();
		const b = f.release("B", `if (!handoff) restart({}); else ready();`);
		const a = f.release("A", `if (!handoff) restart({ runtime: ${JSON.stringify(b)} }); else ready();`);
		f.select(a);
		expect(await f.run(a)).toBe(0);

		const receipts = f.read();
		expect(receipts.map((receipt) => receipt.runtime)).toEqual(["A", "B"]);
		expect(receipts[0].managedInvocation).toBe(f.selector);
		expect(receipts[0].managedWorker).toBe(getRestartRuntimeWorker(a));
		expect(receipts[1].managedInvocation).toBeUndefined();
		expect(receipts[1].managedWorker).toBeUndefined();
	});
});

describe("launcher short-lived fast-path", () => {
	const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
	const bundleCliPath = join(packageDir, "dist", "bundle", "cli.js");
	const packageVersion = requireStringField(
		parseJsonObject(readFileSync(join(packageDir, "package.json"), "utf8")),
		"version",
	);

	function runBundledCliWithSpawnSpy(args: string[], extraEnv: Record<string, string> = {}) {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-fastpath-")));
		roots.push(root);
		const agentDir = join(root, "agent");
		mkdirSync(agentDir, { recursive: true });
		const spawnLog = join(root, "spawns.jsonl");
		const preloadPath = join(root, "spawn-spy.mjs");
		writeFileSync(
			preloadPath,
			`
import childProcess from "node:child_process";
import { appendFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const originalSpawn = childProcess.spawn;
childProcess.spawn = function spiedSpawn(command, args, options) {
	appendFileSync(${JSON.stringify(spawnLog)}, JSON.stringify({ command, args }) + "\\n");
	return originalSpawn.call(this, command, args, options);
};
syncBuiltinESMExports();
`,
		);
		const env: NodeJS.ProcessEnv = {
			...process.env,
			PI_CODING_AGENT_DIR: agentDir,
			PI_OFFLINE: "1",
			PI_SKIP_VERSION_CHECK: "1",
			...extraEnv,
		};
		delete env.NODE_OPTIONS;
		delete env.PI_WORKING_SESSION_EXIT_PATH;
		delete env.PI_WORKING_SESSION_SOCKET;
		const result = spawnSync(process.execPath, ["--import", preloadPath, bundleCliPath, ...args], {
			cwd: root,
			env,
			encoding: "utf8",
			input: "",
			timeout: 30_000,
		});
		const spawns = existsSync(spawnLog)
			? readFileSync(spawnLog, "utf8")
					.trim()
					.split("\n")
					.filter(Boolean)
					.map((line) => {
						const record = parseJsonObject(line);
						return {
							command: requireStringField(record, "command"),
							args: requireStringArrayField(record, "args"),
						};
					})
			: [];
		return { ...result, spawns };
	}

	it("maps worker and runtime paths for bundle and source/unbundled launchers", () => {
		expect(getCliWorkerPath("/pkg/dist/bundle/cli.js")).toBe("/pkg/dist/bundle/cli-worker.js");
		expect(getCliRuntimePath("/pkg/dist/bundle/cli.js")).toBe("/pkg/dist/bundle/cli-runtime.js");
		expect(getCliWorkerPath("/pkg/src/cli-launcher.ts")).toBe("/pkg/src/cli-worker.ts");
		expect(getCliRuntimePath("/pkg/src/cli-launcher.ts")).toBe("/pkg/src/cli.ts");
		expect(getCliWorkerPath("/pkg/dist/cli-launcher.js")).toBe("/pkg/dist/cli-worker.js");
		expect(getCliRuntimePath("/pkg/dist/cli-launcher.js")).toBe("/pkg/dist/cli.js");
	});

	// #670: the direct launcher honors the worker's home-relative package override.
	it("reads --version from a home-relative PI_PACKAGE_DIR", () => {
		const home = mkdtempSync(join(tmpdir(), "pi-version-home-"));
		roots.push(home);
		mkdirSync(join(home, "staged"));
		writeFileSync(join(home, "staged", "package.json"), '{"version":"9.8.7-staged"}');
		const result = runBundledCliWithSpawnSpy(["--version"], {
			HOME: home,
			USERPROFILE: home,
			PI_PACKAGE_DIR: "~/staged",
		});
		expect(result.status).toBe(0);
		expect(result.stdout).toBe("9.8.7-staged\n");
	});

	it("reports the running package and validates its receipt without a runtime bundle", () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-build-info-")));
		roots.push(root);
		const pkg = join(root, "node_modules", "@earendil-works", "pi-coding-agent");
		const cli = join(pkg, "dist", "bundle", "cli.js");
		mkdirSync(dirname(cli), { recursive: true });
		copyFileSync(bundleCliPath, cli);
		copyFileSync(join(packageDir, "package.json"), join(pkg, "package.json"));
		const run = () => spawnSync(process.execPath, [cli, "--build-info"], { cwd: root, encoding: "utf8" });
		const runtime = { node: process.versions.node, platform: process.platform, arch: process.arch };
		const info = {
			package: { name: "@earendil-works/pi-coding-agent", version: packageVersion, path: pkg },
			runtime,
		};
		expect(JSON.parse(run().stdout)).toEqual({ ...info, fork: null });
		const fork = {
			...runtime,
			npm: "test",
			commit: "release",
			catalogSha256: "catalog",
			archiveSha256: "archive",
			validated: true,
		};
		const path = join(root, "fork-release.json");
		writeFileSync(path, JSON.stringify(fork));
		expect(JSON.parse(run().stdout)).toEqual({ ...info, fork });
		writeFileSync(path, "{}");
		const invalid = run();
		expect(invalid.status).toBe(1);
		expect(invalid.stderr).toContain(`Invalid fork release receipt: ${path}`);
	});

	it("handles pure --version and -v without spawning a child worker and falls through on conflicts", async () => {
		const f = await fixture();
		const runtimeDir = join(f.root, "staged-version");
		const bundleDir = join(runtimeDir, "dist", "bundle");
		mkdirSync(bundleDir, { recursive: true });
		writeFileSync(join(runtimeDir, "package.json"), JSON.stringify({ version: "9.8.7-fastpath" }));
		writeFileSync(join(bundleDir, "cli.js"), "");
		writeFileSync(
			join(bundleDir, "cli-runtime.js"),
			`
import { writeFileSync } from "node:fs";
export async function runCli(args) {
	writeFileSync(${JSON.stringify(join(f.root, "runtime-invoked.json"))}, JSON.stringify({
		args, sighupListeners: process.listenerCount("SIGHUP"),
	}));
	return 0;
}
`,
		);
		const a = f.release("A", "ready();");
		writeFileSync(join(a, "dist", "bundle", "cli.js"), "");
		const log = vi.spyOn(console, "log").mockImplementation(() => undefined);

		expect(await runCliLauncher(["--version"], join(bundleDir, "cli.js"))).toBe(0);
		expect(await runCliLauncher(["-v"], join(bundleDir, "cli.js"))).toBe(0);
		expect(await runCliLauncher(["--agent-dir", join(f.root, "agent"), "--version"], join(bundleDir, "cli.js"))).toBe(
			0,
		);
		expect(log.mock.calls.map((call): unknown => call[0])).toEqual([
			"9.8.7-fastpath",
			"9.8.7-fastpath",
			"9.8.7-fastpath",
		]);

		// --version --help falls through to cli-runtime.js without installing SIGHUP ignore before runCli finishes.
		const baselineSighup = process.listenerCount("SIGHUP");
		expect(await runCliLauncher(["--version", "--help"], join(bundleDir, "cli.js"))).toBe(0);
		expect(JSON.parse(readFileSync(join(f.root, "runtime-invoked.json"), "utf8"))).toEqual({
			args: ["--version", "--help"],
			sighupListeners: baselineSighup,
		});

		// Verify real cli-launcher.ts entrypoint does not install SIGHUP ignore during in-process runCli.
		const launcherEntry = join(f.root, "launch-inprocess.mjs");
		writeFileSync(
			launcherEntry,
			`
process.argv = [process.execPath, ${JSON.stringify(join(bundleDir, "cli.js"))}, "--help"];
await import(${JSON.stringify(new URL("../src/cli-launcher.ts", import.meta.url).href)});
`,
		);
		const inProcessChild = spawnSync(process.execPath, [launcherEntry], { encoding: "utf8", timeout: 10_000 });
		expect(inProcessChild.status).toBe(0);
		expect(JSON.parse(readFileSync(join(f.root, "runtime-invoked.json"), "utf8"))).toEqual({
			args: ["--help"],
			sighupListeners: 0,
		});

		// --version --unknown-flag falls through to superviseCli (spawning cli-worker.js).
		expect(await runCliLauncher(["--version", "--unknown-flag"], join(a, "dist", "bundle", "cli.js"))).toBe(0);
		expect(f.read()).toHaveLength(1);
		expect(f.read()[0]?.execArgv[0]).toBe("--max-semi-space-size=8");
	});

	it("keeps the restart socket available to concurrent commands and preserves socket rotation", async () => {
		const root = mkdtempSync(join(tmpdir(), "pi-socket-"));
		roots.push(root);
		const launcher = join(root, "cli.js");
		writeFileSync(launcher, "");
		writeFileSync(join(root, "cli-runtime.js"), "export async function runCli() { return 0; }");
		const socket = join(root, "pi.sock");
		const server = createServer((client) => client.once("data", () => client.end('{"ok":true,"message":"queued"}')));
		await new Promise<void>((resolveListen, reject) => {
			server.once("error", reject).listen(socket, resolveListen);
		});
		vi.stubEnv("PI_RESTART_SOCKET", socket);
		try {
			const metadata = runCliLauncher(["--help"], launcher);
			const restart = runCliLauncher(["restart"], launcher);
			process.env.PI_RESTART_SOCKET = "rotated.sock";
			expect(await Promise.all([metadata, restart])).toEqual([0, 0]);
			expect(process.env.PI_RESTART_SOCKET).toBe("rotated.sock");
		} finally {
			vi.unstubAllEnvs();
			await new Promise<void>((resolveClose) => {
				server.close(() => resolveClose());
			});
		}
	});

	it("preserves worker supervision with --max-semi-space-size=8 for session, mode, print, export, working-session, and error runs", async () => {
		const f = await fixture();
		const a = f.release("A", "ready();");
		const cli = join(a, "dist", "bundle", "cli.js");

		const supervisedInvocations: string[][] = [
			[],
			["--mode", "rpc"],
			["--mode", "json"],
			["-p", "hello"],
			["--print"],
			["--working-session", join(f.root, "ws.json")],
			["--export", join(f.root, "session.jsonl")],
			["--agent-dir"],
			["--mode", "invalid"],
			["-x"],
		];
		for (const args of supervisedInvocations) {
			expect(await runCliLauncher(args, cli)).toBe(0);
		}

		// Working-session transport env vars always force worker supervision, even for --version or --help.
		const previousExitPath = process.env.PI_WORKING_SESSION_EXIT_PATH;
		const previousSocket = process.env.PI_WORKING_SESSION_SOCKET;
		try {
			process.env.PI_WORKING_SESSION_EXIT_PATH = join(f.root, "exit.json");
			expect(await runCliLauncher(["--version"], cli)).toBe(0);
			delete process.env.PI_WORKING_SESSION_EXIT_PATH;
			process.env.PI_WORKING_SESSION_SOCKET = join(f.root, "ws.sock");
			expect(await runCliLauncher(["--help"], cli)).toBe(0);
		} finally {
			if (previousExitPath === undefined) {
				delete process.env.PI_WORKING_SESSION_EXIT_PATH;
			} else {
				process.env.PI_WORKING_SESSION_EXIT_PATH = previousExitPath;
			}
			if (previousSocket === undefined) {
				delete process.env.PI_WORKING_SESSION_SOCKET;
			} else {
				process.env.PI_WORKING_SESSION_SOCKET = previousSocket;
			}
		}

		const receipts = f.read();
		expect(receipts).toHaveLength(supervisedInvocations.length + 2);
		for (const receipt of receipts) {
			expect(receipt.execArgv[0]).toBe("--max-semi-space-size=8");
		}
	});

	it("executes short-lived non-session commands in the bundled CLI without spawning a worker", () => {
		expect(statSync(bundleCliPath).size).toBeLessThanOrEqual(128 * 1024);

		for (const flag of ["--version", "-v"]) {
			const res = runBundledCliWithSpawnSpy([flag]);
			expect(res.status).toBe(0);
			expect(res.stdout).toBe(`${packageVersion}\n`);
			expect(res.spawns).toEqual([]);
		}

		const buildInfo = runBundledCliWithSpawnSpy(["--build-info"], { PI_RESTART_HANDOFF: "outer session" });
		expect(buildInfo.status).toBe(0);
		expect(JSON.parse(buildInfo.stdout)).toMatchObject({
			package: { version: packageVersion },
			runtime: { node: process.versions.node },
		});
		expect(buildInfo.spawns).toEqual([]);

		const help = runBundledCliWithSpawnSpy(["--help"]);
		expect(help.status).toBe(0);
		expect(help.stdout).toContain("Usage:");
		expect(help.spawns).toEqual([]);

		const listModels = runBundledCliWithSpawnSpy(["--list-models"]);
		expect(listModels.status).toBe(0);
		expect(listModels.spawns).toEqual([]);

		const authCheck = runBundledCliWithSpawnSpy(["auth", "check", "--provider", "openai", "--json"]);
		expect(authCheck.status).toBe(1);
		expect(JSON.parse(authCheck.stdout)).toMatchObject({ provider: "openai", status: "not_ready" });
		expect(authCheck.spawns).toEqual([]);

		const listPkg = runBundledCliWithSpawnSpy(["list"]);
		expect(listPkg.status).toBe(0);
		expect(listPkg.stdout).toContain("No packages installed.");
		expect(listPkg.spawns).toEqual([]);

		for (const helpArgs of [
			["config", "--help"],
			["mcp", "--help"],
			["install", "--help"],
		]) {
			const cmd = runBundledCliWithSpawnSpy(helpArgs);
			expect(cmd.status).toBe(0);
			expect(cmd.spawns).toEqual([]);
		}
	}, 30_000);

	it("still spawns the --max-semi-space-size=8 worker for bundled --mode rpc runs", () => {
		const rpc = runBundledCliWithSpawnSpy(["--no-session", "--mode", "rpc"]);
		expect(rpc.status).toBe(0);
		expect(rpc.spawns).toHaveLength(1);
		expect(rpc.spawns[0]?.args[0]).toBe("--max-semi-space-size=8");
		expect(rpc.spawns[0]?.args.some((arg) => arg.endsWith("cli-worker.js"))).toBe(true);
	});

	// Regression from fitchmultz/pi#670.
	it("uses the same PI_PACKAGE_DIR override for fast and offline version requests", () => {
		const home = realpathSync(mkdtempSync(join(tmpdir(), "pi-version-home-")));
		roots.push(home);
		const packageOverride = join(home, "package assets");
		mkdirSync(packageOverride);
		writeFileSync(join(packageOverride, "package.json"), JSON.stringify({ version: "9.8.7-override" }));
		for (const override of ["~/package assets", pathToFileURL(packageOverride).href]) {
			const env = { HOME: home, USERPROFILE: home, PI_PACKAGE_DIR: override };
			for (const args of [["--version"], ["--version", "--offline"]]) {
				const result = runBundledCliWithSpawnSpy(args, env);
				expect(result.status, result.stderr).toBe(0);
				expect(result.stdout, `${args.join(" ")} with ${override}`).toBe("9.8.7-override\n");
			}
		}
	});
});
