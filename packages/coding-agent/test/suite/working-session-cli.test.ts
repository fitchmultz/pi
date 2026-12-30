import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Container } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import { getRestartArgs } from "../../src/cli/launcher.ts";
import { RESTART_HANDOFF_ENV } from "../../src/cli/restart-protocol.ts";
import { ENV_AGENT_DIR } from "../../src/config.ts";
import { createAgentSessionRuntime } from "../../src/core/agent-session-runtime.ts";
import { createAgentSessionFromServices, createAgentSessionServices } from "../../src/core/agent-session-services.ts";
import { DefaultResourceLoader } from "../../src/core/resource-loader.ts";
import { createAgentSession } from "../../src/core/sdk.ts";
import { getDefaultSessionDirPath, SessionManager } from "../../src/core/session-manager.ts";
import { initTheme } from "../../src/core/theme/theme.ts";
import { openWorkingSession } from "../../src/core/working-session.ts";
import { InteractiveMode } from "../../src/modes/interactive/interactive-mode.ts";
import { RpcClient } from "../../src/modes/rpc/rpc-client.ts";
import { createHarness } from "./harness.ts";

// The SDK cannot exercise main's dispatcher before extension factories run.
const cliPath = resolve(import.meta.dirname, "../../src/cli.ts");
const resolverUrl = pathToFileURL(resolve(import.meta.dirname, "../../src/experimental/source-resolver.ts")).href;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function requireDefined<T>(value: T | undefined, label: string): T {
	if (value === undefined) {
		throw new Error(`expected ${label}`);
	}
	return value;
}

async function invokeInteractiveProtoMethod(
	name: string,
	receiver: object,
	args: readonly unknown[] = [],
): Promise<unknown> {
	const interactiveProto: unknown = InteractiveMode.prototype;
	if (!isRecord(interactiveProto)) {
		throw new Error("expected InteractiveMode.prototype object");
	}
	const method = interactiveProto[name];
	if (typeof method !== "function") {
		throw new Error(`expected ${name} method`);
	}
	const result: unknown = Reflect.apply(method, receiver, args);
	return await Promise.resolve(result);
}

async function runCli(args: string[], cwd: string, env: NodeJS.ProcessEnv) {
	const child = spawn(process.execPath, ["--import", resolverUrl, cliPath, ...args], {
		cwd,
		env,
		stdio: ["ignore", "pipe", "pipe"],
	});
	let stdout = "";
	let stderr = "";
	child.stdout.on("data", (chunk: Buffer | string) => {
		stdout += chunk.toString();
	});
	child.stderr.on("data", (chunk: Buffer | string) => {
		stderr += chunk.toString();
	});
	return new Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>(
		(done, reject) => {
			const timer = setTimeout(() => child.kill("SIGKILL"), 10000);
			child.on("error", (error) => {
				clearTimeout(timer);
				reject(error);
			});
			child.on("close", (code, signal) => {
				clearTimeout(timer);
				done({ code, signal, stdout, stderr });
			});
		},
	);
}

async function proxy(label: string) {
	const origin = http.createServer((request, response) => {
		if (request.url === "/timeout") {
			const timer = setTimeout(() => response.end(label), 2500);
			response.on("close", () => clearTimeout(timer));
		} else {
			response.end(label);
		}
	});
	await new Promise<void>((done) => {
		origin.listen(0, "127.0.0.1", done);
	});
	const originAddress = origin.address();
	if (originAddress === null || typeof originAddress === "string") {
		throw new Error("Origin did not bind");
	}
	const server = http.createServer();
	server.on("connect", (_request, client, head) => {
		const upstream = net.connect(originAddress.port, "127.0.0.1", () => {
			client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
			if (head.length > 0) {
				upstream.write(head);
			}
			client.pipe(upstream).pipe(client);
		});
		upstream.on("error", () => client.destroy());
		client.on("error", () => upstream.destroy());
		client.on("close", () => upstream.destroy());
	});
	await new Promise<void>((done) => {
		server.listen(0, "127.0.0.1", done);
	});
	const address = server.address();
	if (address === null || typeof address === "string") {
		throw new Error("Proxy did not bind");
	}
	return {
		url: `http://127.0.0.1:${address.port}`,
		async close() {
			origin.closeAllConnections();
			await Promise.all([
				new Promise<void>((done) => {
					server.close(() => done());
				}),
				new Promise<void>((done) => {
					origin.close(() => done());
				}),
			]);
		},
	};
}

describe("CLI working-session bootstrap", () => {
	it("admits one manager and releases the restored journal after RPC switches sessions", async () => {
		const h = await createHarness();
		const statePath = join(h.tempDir, "working-session.json");
		const observation = join(h.tempDir, "ownership.json");
		const preload = join(h.tempDir, "observe.mjs");
		const managerUrl = new URL("../../src/core/session-manager.ts", import.meta.url).href;
		writeFileSync(
			preload,
			`
import { writeFileSync } from "node:fs";
import { SessionManager } from ${JSON.stringify(managerUrl)};
const managers = [], entries = [];
const open = SessionManager.fromWorkingSession;
SessionManager.fromWorkingSession = function(...args) {
	const manager = open.apply(this, args);
	managers.push(new WeakRef(manager));
	entries.push(new WeakRef(args[3].at(-1)));
	return manager;
};
const get = SessionManager.prototype.getEntries;
SessionManager.prototype.getEntries = function(...args) {
	if (args.length === 0) {
		global.gc();
		writeFileSync(${JSON.stringify(observation)}, JSON.stringify({
			opens: managers.length, managers: managers.filter(ref => ref.deref()).length,
			entries: entries.filter(ref => ref.deref()).length
		}));
	}
	return get.apply(this, args);
};`,
		);
		const client = new RpcClient({
			cliPath,
			cwd: h.tempDir,
			args: ["--working-session", statePath],
			env: {
				[ENV_AGENT_DIR]: h.tempDir,
				PI_OFFLINE: "1",
				NODE_OPTIONS: `--expose-gc --import=${resolverUrl} --import=${pathToFileURL(preload).href}`,
			},
		});
		try {
			h.sessionManager.appendCustomEntry("restore-probe", { value: "original" });
			const hold = await h.session.acquireWorkingSession();
			hold.state.model = { provider: "anthropic", id: "claude-haiku-5-5" };
			requireDefined(hold.state.launch, "launch descriptor").offline = true;
			writeFileSync(statePath, JSON.stringify(hold.state));
			await hold.release();
			await client.start();
			expect((await client.getEntries()).entries.at(-1)).toMatchObject({ customType: "restore-probe" });
			expect(JSON.parse(readFileSync(observation, "utf8"))).toEqual({ opens: 1, managers: 1, entries: 1 });
			expect(await client.newSession()).toEqual({ cancelled: false });
			await client.getEntries();
			expect(JSON.parse(readFileSync(observation, "utf8"))).toEqual({ opens: 1, managers: 0, entries: 0 });
		} finally {
			await client.stop();
			h.cleanup();
		}
	});

	it.each([
		{ policy: { noTools: "all" as const }, expected: [] },
		{ policy: { noTools: "builtin" as const }, expected: ["probe"] },
		{ policy: { tools: ["r*", "probe", "bash"], excludeTools: ["b*"] }, expected: ["probe", "read"] },
		{ policy: { noTools: "all" as const, tools: ["+read"] }, expected: ["read"] },
		{ policy: { tools: ["-write"], excludeTools: ["b*"] }, expected: ["edit", "probe", "read"] },
		{ policy: { excludeTools: ["b*"] }, expected: ["edit", "probe", "read", "write"] },
		{ policy: { tools: ["read"] }, expected: ["read"], restart: ["--tools", "read"] },
	])(
		"uses the saved launch policy, not the active selection, on /new: $policy (PIF-362)",
		async ({ policy, expected, restart }) => {
			const h = await createHarness();
			try {
				const cwd = h.tempDir;
				const observation = join(cwd, "tools.txt");
				const extension = join(cwd, "observe.ts");
				writeFileSync(
					extension,
					`import { appendFileSync } from "node:fs";
export default function(pi) {
	pi.registerTool({ name: "probe", label: "Probe", description: "Probe", parameters: { type: "object", properties: {} },
		execute: async () => ({ content: [], details: {} }) });
	pi.on("session_start", () => appendFileSync(${JSON.stringify(observation)}, JSON.stringify(pi.getActiveTools().sort()) + "\\n"));
	pi.registerCommand("replace", { handler: async (_args, ctx) => { await ctx.newSession(); } });
}`,
				);
				const loader = new DefaultResourceLoader({
					cwd,
					agentDir: cwd,
					settingsManager: h.settingsManager,
					noExtensions: true,
					additionalExtensionPaths: [extension],
				});
				await loader.reload();
				h.session.modelRuntime.setOffline(true);
				const { session } = await createAgentSession({
					cwd,
					agentDir: cwd,
					model: h.session.modelRuntime.getModel("anthropic", "claude-haiku-5-5"),
					modelRuntime: h.session.modelRuntime,
					settingsManager: h.settingsManager,
					resourceLoader: loader,
					sessionManager: SessionManager.inMemory(cwd),
					...policy,
				});
				const statePath = join(cwd, "working-session.json");
				const env: NodeJS.ProcessEnv = { ...process.env, [ENV_AGENT_DIR]: cwd, PI_OFFLINE: "1" };
				try {
					expect(session.getActiveToolNames().sort()).toEqual(expected);
					session.setActiveToolsByName([]);
					const hold = await session.acquireWorkingSession();
					try {
						writeFileSync(statePath, JSON.stringify(hold.state));
						if (restart) {
							env[RESTART_HANDOFF_ENV] = JSON.stringify({
								sessionId: hold.state.header.id,
								sessionFile: "",
								workingSession: statePath,
							});
						}
					} finally {
						await hold.release();
					}
				} finally {
					await session.dispose();
				}
				const args = restart ? getRestartArgs(restart) : [];
				const result = await runCli([...args, "--working-session", statePath, "--print", "/replace"], cwd, env);
				expect(result.code, result.stderr).toBe(0);
				expect(readFileSync(observation, "utf8")).toBe(`[]\n${JSON.stringify(expected)}\n`);
			} finally {
				h.cleanup();
			}
		},
	);

	it.each([true, false])("keeps MCP and flags across /new; disabled=%s (PIF-361)", async (disabled) => {
		const h = await createHarness();
		try {
			const hold = await h.session.acquireWorkingSession();
			const state = hold.state;
			await hold.release();
			const model = h.session.modelRuntime.getModel("anthropic", "claude-haiku-5-5");
			if (!model) {
				throw new Error("Native capture model missing");
			}
			state.model = { provider: model.provider, id: model.id };
			const observation = join(h.tempDir, "commands.json");
			const factoryLoads = join(h.tempDir, "factory-loads");
			const extension = join(h.tempDir, "observe.ts");
			writeFileSync(
				extension,
				`import {appendFileSync, existsSync, readFileSync, writeFileSync} from "node:fs";
export default function(pi) {
	appendFileSync(${JSON.stringify(factoryLoads)}, "load\\n");
	const path = ${JSON.stringify(observation)};
	pi.on("session_start", (event) => {
		const observed = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : [];
		observed.push({
			event,
			mcp: pi.getCommands().some(command => command.name === "mcp"),
			flag: pi.getFlag("saved-choice"), enabled: pi.getFlag("saved-toggle"),
			retyped: pi.getFlag("retyped"), offline: process.env.PI_OFFLINE
		});
		writeFileSync(path, JSON.stringify(observed));
	});
	pi.registerFlag("saved-choice", {type: "string", default: "new default"});
	pi.registerFlag("saved-toggle", {type: "boolean", default: ${disabled}});
	pi.registerFlag("retyped", {type: "boolean", default: true});
	pi.registerCommand("replace", {handler: async (_args, ctx) => {await ctx.newSession();}});
}`,
			);
			const launch = requireDefined(state.launch, "launch descriptor");
			launch.extensions = ["builtin:mcp", extension];
			launch.offline = true;
			state.flags = [
				["saved-choice", "saved selection"],
				["saved-toggle", !disabled],
				["removed-flag", true],
				["retyped", "off"],
			];
			if (disabled) {
				launch.disabledBuiltinExtensions = ["mcp"];
			}
			// Empty native history must not acquire synthetic model/thinking metadata on startup.
			state.entries = [];
			state.leafId = null;
			state.sessionFile = join(h.tempDir, "empty-native.jsonl");
			const statePath = join(h.tempDir, "working-session.json");
			writeFileSync(statePath, JSON.stringify(state));
			const handoff = disabled
				? JSON.stringify({ sessionId: state.header.id, sessionFile: state.sessionFile, workingSession: statePath })
				: undefined;
			const result = await runCli(
				["--working-session", statePath, "--print", disabled ? "--removed-flag=true" : "--no-mcp", "/replace"],
				h.tempDir,
				{ ...process.env, [ENV_AGENT_DIR]: h.tempDir, [RESTART_HANDOFF_ENV]: handoff, PI_OFFLINE: "1" },
			);
			expect(result.signal).toBeNull();
			expect(result.code, result.stderr).toBe(0);
			const flags = { mcp: !disabled, flag: "saved selection", enabled: !disabled, retyped: true, offline: "1" };
			expect(JSON.parse(readFileSync(observation, "utf8"))).toEqual([
				{ ...flags, event: { type: "session_start", reason: "startup", restoredFromWorkingSession: true } },
				{ ...flags, event: { type: "session_start", reason: "new", previousSessionFile: state.sessionFile } },
			]);
			expect(readFileSync(factoryLoads, "utf8")).toBe("load\nload\n");
			expect(readFileSync(state.sessionFile, "utf8")).toBe(`${JSON.stringify(state.header)}\n`);
		} finally {
			h.cleanup();
		}
	});

	it.each([false, true])("does not replay a consumed launch flag on /new; restored=%s (PIF-362)", async (restore) => {
		const h = await createHarness();
		try {
			const extension = join(h.tempDir, "once.ts");
			const observations = join(h.tempDir, "values");
			writeFileSync(
				extension,
				`import { appendFileSync } from "node:fs";
export default function(pi) {
	pi.registerFlag("once", {type: "boolean", default: false});
	pi.registerFlag("restored-only", {type: "boolean", default: false});
	pi.on("session_start", () => appendFileSync(${JSON.stringify(observations)}, pi.getFlag("once") + " " + pi.getFlag("restored-only") + "\\n"));
	pi.registerCommand("replace", {handler: async (_args, ctx) => {
		pi.resetFlag("once");
		pi.resetFlag("restored-only");
		await ctx.newSession();
	}});
}`,
			);
			let args = ["-e", extension];
			if (restore) {
				const hold = await h.session.acquireWorkingSession({ entries: "inline" });
				const { state } = hold;
				await hold.release();
				requireDefined(state.launch, "launch descriptor").extensions = [extension];
				const model = requireDefined(h.session.modelRuntime.getModel("anthropic", "claude-haiku-5-5"), "CLI model");
				state.model = { provider: model.provider, id: model.id };
				state.flags = [
					["once", false],
					["restored-only", true],
				];
				state.sessionFile = join(h.tempDir, "native.jsonl");
				const path = join(h.tempDir, "working-session.json");
				writeFileSync(path, JSON.stringify(state));
				args = ["--working-session", path];
			}
			const result = await runCli([...args, "--once", "--print", "/replace"], h.tempDir, {
				...process.env,
				[ENV_AGENT_DIR]: h.tempDir,
				PI_OFFLINE: "1",
			});
			expect(result.code, result.stderr).toBe(0);
			expect(readFileSync(observations, "utf8")).toBe(`true ${restore}\nfalse false\n`);
		} finally {
			h.cleanup();
		}
	});

	it("still rejects an unregistered fresh CLI flag", async () => {
		const h = await createHarness();
		try {
			const result = await runCli(["--nonexistent", "--print"], h.tempDir, {
				...process.env,
				[ENV_AGENT_DIR]: h.tempDir,
				PI_OFFLINE: "1",
			});
			expect(result.code).toBe(1);
			expect(result.stderr).toContain("Unknown option: --nonexistent");
		} finally {
			h.cleanup();
		}
	});

	it("interprets CLI values using the first duplicate flag registration", async () => {
		const h = await createHarness();
		try {
			const services = await createAgentSessionServices({
				cwd: h.tempDir,
				agentDir: h.tempDir,
				modelRuntime: h.session.modelRuntime,
				resourceLoaderOptions: {
					extensionFactories: [
						(pi) => pi.registerFlag("shared", { type: "boolean", default: false }),
						(pi) => pi.registerFlag("shared", { type: "string", default: "later" }),
					],
				},
				extensionFlagValues: new Map([["shared", "off"]]),
			});
			expect(services.resourceLoader.getExtensions().runtime.flagValues.get("shared")).toBe(false);
		} finally {
			h.cleanup();
		}
	});

	it.each(["SDK", "services"] as const)("reconciles native restore flags through %s", async (host) => {
		const h = await createHarness();
		try {
			const extension = join(h.tempDir, "restore-flags.ts");
			const loads = join(h.tempDir, "restore-flag-loads");
			writeFileSync(
				extension,
				`
import { appendFileSync } from "node:fs";
export default function (pi) {
	appendFileSync(${JSON.stringify(loads)}, "load\\n");
	pi.registerFlag("keep", { type: "string", default: "default" });
	pi.registerFlag("retyped", { type: "boolean", default: false });
	pi.registerFlag("override", { type: "string" });
}
`,
			);
			const hold = await h.session.acquireWorkingSession({ entries: "inline" });
			const { state } = hold;
			await hold.release();
			const launch = requireDefined(state.launch, "launch descriptor");
			launch.extensions = [extension];
			state.flags = [
				["keep", "saved"],
				["retyped", "wrong type"],
				["removed", true],
				["override", "saved override"],
			];
			const modelRuntime = h.session.modelRuntime;
			const model = requireDefined(modelRuntime.getModel("anthropic", "claude-haiku-5-5"), "restore model");
			state.model = { provider: model.provider, id: model.id };
			const override = host === "SDK" ? "saved override" : "explicit";
			const flags = { keep: "saved", retyped: false, override };
			const create = async () => {
				if (host === "SDK") {
					return createAgentSession({ workingSession: state, modelRuntime });
				}
				const services = await createAgentSessionServices({
					cwd: h.tempDir,
					modelRuntime,
					workingSession: state,
					extensionFlagValues: new Map([["override", override]]),
				});
				expect(Object.fromEntries(services.resourceLoader.getExtensions().runtime.flagValues)).toEqual(flags);
				return createAgentSessionFromServices({
					services,
					sessionManager: h.sessionManager,
					workingSession: state,
				});
			};
			const { session } = await create();
			try {
				const restored = await session.acquireWorkingSession();
				await restored.release();
				expect(Object.fromEntries(restored.state.flags)).toEqual(flags);
				expect(readFileSync(loads, "utf8")).toBe("load\n");
			} finally {
				await session.dispose();
			}
		} finally {
			h.cleanup();
		}
	});

	it("refuses launch-less artifacts before materializing their missing journal", async () => {
		const h = await createHarness();
		try {
			const hold = await h.session.acquireWorkingSession();
			const state = hold.state;
			await hold.release();
			delete state.launch;
			state.sessionFile = join(h.tempDir, "refused.jsonl");
			const statePath = join(h.tempDir, "working-session.json");
			writeFileSync(statePath, JSON.stringify(state));
			const result = await runCli(["--working-session", statePath, "--help"], h.tempDir, {
				...process.env,
				[ENV_AGENT_DIR]: h.tempDir,
				PI_OFFLINE: "1",
			});
			expect(existsSync(state.sessionFile)).toBe(false);
			expect(result.signal).toBeNull();
			expect(result.code).toBe(1);
			expect(result.stderr).toContain("CLI native restore requires a launch descriptor");
		} finally {
			h.cleanup();
		}
	});

	it.each([
		{ args: ["--version"], output: /^\d+\.\d+\.\d+/ },
		{ args: ["--build-info"], output: /"fork": null/ },
		{ args: ["config", "--help"], output: /config/ },
		{ args: ["update", "--help"], output: /update/ },
	])("keeps command routing with invalid global settings: $args", async ({ args, output }) => {
		const h = await createHarness();
		try {
			const agentDir = join(h.tempDir, "agent");
			mkdirSync(agentDir);
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ httpIdleTimeoutMs: "5m" }));
			const result = await runCli(args, h.tempDir, {
				...process.env,
				[ENV_AGENT_DIR]: agentDir,
				PI_OFFLINE: "1",
			});
			expect(result.signal).toBeNull();
			expect(result.stderr).toBe("");
			expect(result.code).toBe(0);
			expect(result.stdout).toMatch(output);
		} finally {
			h.cleanup();
		}
	});

	it("keeps normal timeout validation with invalid global settings", async () => {
		const h = await createHarness();
		try {
			const agentDir = join(h.tempDir, "agent");
			mkdirSync(agentDir);
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ httpIdleTimeoutMs: "5m" }));
			const result = await runCli(["--print", "--no-extensions", "--no-session"], h.tempDir, {
				...process.env,
				[ENV_AGENT_DIR]: agentDir,
				PI_OFFLINE: "1",
			});
			expect(result.signal).toBeNull();
			expect(result.code).toBe(1);
			expect(result.stderr).toContain("Invalid httpIdleTimeoutMs setting: 5m");
		} finally {
			h.cleanup();
		}
	});

	it.each([false, true])(
		"restores proxy and effective idle timeout before factories; caller env=%s",
		async (explicit) => {
			const savedProxy = await proxy("saved A");
			const diskProxy = await proxy("disk B");
			const callerProxy = await proxy("caller C");
			const h = await createHarness({ settings: { httpProxy: savedProxy.url, httpIdleTimeoutMs: 5000 } });
			try {
				const agentDir = join(h.tempDir, "agent");
				mkdirSync(agentDir);
				writeFileSync(
					join(agentDir, "settings.json"),
					JSON.stringify({ httpProxy: diskProxy.url, httpIdleTimeoutMs: 5000, extensions: [] }),
				);
				mkdirSync(join(h.tempDir, ".pi"));
				writeFileSync(join(h.tempDir, ".pi", "settings.json"), JSON.stringify({ extensions: [] }));
				const layerObservation = join(h.tempDir, "saved-layer-loaded");
				writeFileSync(
					join(h.tempDir, "layer.ts"),
					`import {writeFileSync} from "node:fs"; export default function() {
	writeFileSync(${JSON.stringify(layerObservation)}, "saved project origin");
}`,
				);
				const model = h.session.modelRuntime.getModel("anthropic", "claude-haiku-5-5");
				if (!model) {
					throw new Error("Native capture model missing");
				}
				const observation = join(h.tempDir, "factory.json");
				const extension = join(h.tempDir, "factory.ts");
				writeFileSync(
					extension,
					`import {writeFileSync} from "node:fs";
export default async function() {
	if (!process.env.NATIVE_PROXY_PROBE) return;
	const route = await fetch("http://native-bootstrap.invalid/probe").then(response => response.text());
	let timeoutCode;
	try { await fetch("http://native-bootstrap.invalid/timeout"); }
	catch (error) { timeoutCode = error.cause?.code; }
	writeFileSync(${JSON.stringify(observation)}, JSON.stringify({
		http: process.env.HTTP_PROXY, https: process.env.HTTPS_PROXY, route, timeoutCode,
		offline: process.env.PI_OFFLINE
	}));
}`,
				);
				const loader = new DefaultResourceLoader({
					cwd: h.tempDir,
					agentDir,
					settingsManager: h.settingsManager,
					additionalExtensionPaths: [extension],
					noContextFiles: true,
				});
				await loader.reload();
				h.session.modelRuntime.setOffline(true);
				const initial = await createAgentSession({
					cwd: h.tempDir,
					agentDir,
					model,
					modelRuntime: h.session.modelRuntime,
					settingsManager: h.settingsManager,
					resourceLoader: loader,
					sessionManager: SessionManager.inMemory(h.tempDir),
				});
				const statePath = join(h.tempDir, "working-session.json");
				try {
					// Capture unsent overrides after normal resource reload has read settings.
					// Proxy selection is global-only; idle timeout uses the effective value.
					h.settingsManager.applyOverrides({
						httpProxy: "http://ignored-project.invalid:4040",
						httpIdleTimeoutMs: 10,
					});
					const hold = await initial.session.acquireWorkingSession();
					expect(hold.state.settings.httpIdleTimeoutMs).toBe(10);
					expect(hold.state.settingsLayers.global.httpIdleTimeoutMs).toBe(5000);
					expect(hold.state.settingsLayers.global.httpProxy).toBe(savedProxy.url);
					requireDefined(hold.state.launch, "launch descriptor").trustProject = true;
					hold.state.settingsLayers.project.extensions = ["../layer.ts"];
					hold.state.settings.extensions = ["../layer.ts"];
					writeFileSync(statePath, JSON.stringify(hold.state));
					await hold.release();
				} finally {
					await initial.session.dispose();
				}
				const env: NodeJS.ProcessEnv = {
					...process.env,
					[ENV_AGENT_DIR]: agentDir,
					PI_OFFLINE: "1",
					NATIVE_PROXY_PROBE: "1",
				};
				for (const key of [
					"HTTP_PROXY",
					"HTTPS_PROXY",
					"http_proxy",
					"https_proxy",
					"ALL_PROXY",
					"all_proxy",
					"NO_PROXY",
					"no_proxy",
				]) {
					delete env[key];
				}
				if (explicit) {
					env.HTTP_PROXY = callerProxy.url;
					env.HTTPS_PROXY = callerProxy.url;
				}
				const { stdout: _stdout, ...result } = await runCli(
					["--working-session", statePath, "--help"],
					h.tempDir,
					env,
				);
				expect(result).toEqual({ code: 0, signal: null, stderr: "" });
				expect(JSON.parse(readFileSync(observation, "utf8"))).toEqual({
					http: explicit ? callerProxy.url : savedProxy.url,
					https: explicit ? callerProxy.url : savedProxy.url,
					route: explicit ? "caller C" : "saved A",
					timeoutCode: "UND_ERR_HEADERS_TIMEOUT",
					offline: "1",
				});
				expect(readFileSync(layerObservation, "utf8")).toBe("saved project origin");
			} finally {
				h.cleanup();
				await Promise.all([savedProxy.close(), diskProxy.close(), callerProxy.close()]);
			}
		},
		15000,
	);

	// PIF-222: managed restart handoffs reload disk settings while keeping transient overrides and single-pass loading.
	async function runManagedRestartHandoff(scenario: "disk-refresh" | "transient-override" | "invalid-disk-json") {
		const savedProxy = await proxy("saved A");
		const diskProxy = await proxy("disk B");
		const initialTimeout = scenario === "transient-override" ? 5000 : 10;
		const h = await createHarness({ settings: { httpProxy: savedProxy.url, httpIdleTimeoutMs: initialTimeout } });
		try {
			const agentDir = join(h.tempDir, "agent");
			mkdirSync(agentDir);
			mkdirSync(join(h.tempDir, ".pi"));
			const oldLayerObservation = join(h.tempDir, "old-layer-loaded");
			const newLayerObservation = join(h.tempDir, "new-layer-loaded");
			const transientObservation = join(h.tempDir, "transient-ext-loaded");
			writeFileSync(
				join(h.tempDir, "old-layer.ts"),
				`import {writeFileSync} from "node:fs"; export default function() { writeFileSync(${JSON.stringify(oldLayerObservation)}, "old"); }`,
			);
			writeFileSync(
				join(h.tempDir, "new-layer.ts"),
				`import {writeFileSync} from "node:fs"; export default function() { writeFileSync(${JSON.stringify(newLayerObservation)}, "new"); }`,
			);
			const transientExtension = join(h.tempDir, "transient-ext.ts");
			writeFileSync(
				transientExtension,
				`import {writeFileSync} from "node:fs"; export default function() { writeFileSync(${JSON.stringify(transientObservation)}, "transient"); }`,
			);

			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({ httpProxy: savedProxy.url, httpIdleTimeoutMs: initialTimeout }),
			);
			writeFileSync(join(h.tempDir, ".pi", "settings.json"), JSON.stringify({ extensions: ["../old-layer.ts"] }));

			const model = h.session.modelRuntime.getModel("anthropic", "claude-haiku-5-5");
			if (!model) {
				throw new Error("Native capture model missing");
			}
			const observation = join(h.tempDir, "factory.json");
			const extension = join(h.tempDir, "factory.ts");
			writeFileSync(
				extension,
				`import {existsSync, readFileSync, writeFileSync} from "node:fs";
export default async function() {
	if (!process.env.NATIVE_RESTART_PROBE) return;
	const previous = existsSync(${JSON.stringify(observation)}) ? JSON.parse(readFileSync(${JSON.stringify(observation)}, "utf8")) : { calls: 0 };
	const route = await fetch("http://native-bootstrap.invalid/probe").then(response => response.text());
	let delayed;
	try { delayed = await fetch("http://native-bootstrap.invalid/timeout").then(response => response.text()); }
	catch (error) { delayed = error.cause?.code ?? String(error); }
	writeFileSync(${JSON.stringify(observation)}, JSON.stringify({
		calls: previous.calls + 1,
		http: process.env.HTTP_PROXY,
		route,
		delayed,
	}));
}`,
			);

			const loader = new DefaultResourceLoader({
				cwd: h.tempDir,
				agentDir,
				settingsManager: h.settingsManager,
				additionalExtensionPaths: [extension],
				noContextFiles: true,
			});
			await loader.reload();
			h.session.modelRuntime.setOffline(true);
			const initial = await createAgentSession({
				cwd: h.tempDir,
				agentDir,
				model,
				modelRuntime: h.session.modelRuntime,
				settingsManager: h.settingsManager,
				resourceLoader: loader,
				sessionManager: SessionManager.inMemory(h.tempDir),
			});
			const statePath = join(h.tempDir, "working-session.json");
			try {
				if (scenario === "transient-override") {
					h.settingsManager.applyOverrides({
						httpIdleTimeoutMs: 10,
						extensions: [transientExtension],
					});
				}
				const hold = await initial.session.acquireWorkingSession();
				requireDefined(hold.state.launch, "launch descriptor").trustProject = true;
				hold.state.settingsLayers.project.extensions = ["../old-layer.ts"];
				if (scenario !== "transient-override") {
					hold.state.settings.extensions = ["../old-layer.ts"];
				}
				writeFileSync(statePath, JSON.stringify(hold.state));
				await hold.release();
			} finally {
				await initial.session.dispose();
			}

			// Edit disk settings after capture, simulating external updates before replacement worker boot.
			if (scenario === "disk-refresh") {
				// Delete httpIdleTimeoutMs and switch httpProxy + project extension on disk.
				writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ httpProxy: diskProxy.url }));
				writeFileSync(join(h.tempDir, ".pi", "settings.json"), JSON.stringify({ extensions: ["../new-layer.ts"] }));
			} else if (scenario === "transient-override") {
				writeFileSync(
					join(agentDir, "settings.json"),
					JSON.stringify({ httpProxy: diskProxy.url, httpIdleTimeoutMs: 5000 }),
				);
				writeFileSync(join(h.tempDir, ".pi", "settings.json"), JSON.stringify({ extensions: [] }));
			} else {
				writeFileSync(join(agentDir, "settings.json"), "{ invalid json");
				writeFileSync(join(h.tempDir, ".pi", "settings.json"), JSON.stringify({ extensions: ["../new-layer.ts"] }));
			}

			const parsedSavedState: unknown = JSON.parse(readFileSync(statePath, "utf8"));
			if (
				!isRecord(parsedSavedState) ||
				!isRecord(parsedSavedState.header) ||
				typeof parsedSavedState.header.id !== "string"
			) {
				throw new Error("expected saved working-session header id");
			}
			const env: NodeJS.ProcessEnv = {
				...process.env,
				[ENV_AGENT_DIR]: agentDir,
				PI_OFFLINE: "1",
				NATIVE_RESTART_PROBE: "1",
				[RESTART_HANDOFF_ENV]: JSON.stringify({
					sessionId: parsedSavedState.header.id,
					sessionFile: join(h.tempDir, "session.jsonl"),
					workingSession: statePath,
				}),
			};
			for (const key of [
				"HTTP_PROXY",
				"HTTPS_PROXY",
				"http_proxy",
				"https_proxy",
				"ALL_PROXY",
				"all_proxy",
				"NO_PROXY",
				"no_proxy",
			]) {
				delete env[key];
			}

			const result = await runCli(["--working-session", statePath, "--help"], h.tempDir, env);
			expect(result.signal).toBeNull();
			expect(result.code, result.stderr).toBe(0);
			const observed: unknown = JSON.parse(readFileSync(observation, "utf8"));
			if (!isRecord(observed)) {
				throw new Error("expected observed object");
			}
			expect(observed.calls).toBe(1);
			return {
				result,
				observed,
				savedProxyUrl: savedProxy.url,
				diskProxyUrl: diskProxy.url,
				newLayerLoaded: existsSync(newLayerObservation),
				oldLayerLoaded: existsSync(oldLayerObservation),
				transientLoaded: existsSync(transientObservation),
			};
		} finally {
			h.cleanup();
			await Promise.all([savedProxy.close(), diskProxy.close()]);
		}
	}

	it("handles managed restart handoff settings cleanly: disk-refresh", async () => {
		const { result, observed, diskProxyUrl, newLayerLoaded, oldLayerLoaded } =
			await runManagedRestartHandoff("disk-refresh");
		expect(result.stderr).toBe("");
		expect(observed).toEqual({
			calls: 1,
			http: diskProxyUrl,
			route: "disk B",
			delayed: "disk B",
		});
		expect(newLayerLoaded).toBe(true);
		expect(oldLayerLoaded).toBe(false);
	}, 15000);

	it("handles managed restart handoff settings cleanly: transient-override", async () => {
		const { result, observed, diskProxyUrl, transientLoaded } = await runManagedRestartHandoff("transient-override");
		expect(result.stderr).toBe("");
		expect(observed).toEqual({
			calls: 1,
			http: diskProxyUrl,
			route: "disk B",
			delayed: "UND_ERR_HEADERS_TIMEOUT",
		});
		expect(transientLoaded).toBe(true);
	}, 15000);

	it("handles managed restart handoff settings cleanly: invalid-disk-json", async () => {
		const { result, observed, savedProxyUrl, newLayerLoaded } = await runManagedRestartHandoff("invalid-disk-json");
		expect(result.stderr).toContain("Invalid settings file");
		expect(observed).toEqual({
			calls: 1,
			http: savedProxyUrl,
			route: "saved A",
			delayed: "UND_ERR_HEADERS_TIMEOUT",
		});
		expect(newLayerLoaded).toBe(true);
	}, 15000);

	it("preserves custom agentDir default session routing across SDK createAgentSession and CLI --working-session restore without ENV_AGENT_DIR", async () => {
		const h = await createHarness();
		try {
			const customAgentDir = join(h.tempDir, "custom-agent");
			const ambientAgentDir = join(h.tempDir, "ambient-agent");
			const projectA = join(h.tempDir, "project-a");
			const projectB = join(h.tempDir, "project-b");
			mkdirSync(join(customAgentDir, "extensions"), { recursive: true });
			mkdirSync(ambientAgentDir, { recursive: true });
			mkdirSync(projectA, { recursive: true });
			mkdirSync(projectB, { recursive: true });

			const probeOutput = join(h.tempDir, "cli-probe.json");
			writeFileSync(
				join(customAgentDir, "extensions", "probe.ts"),
				`import { writeFileSync } from "node:fs";
export default function(pi) {
	pi.on("session_start", (_event, ctx) => {
		writeFileSync(${JSON.stringify(probeOutput)}, JSON.stringify({
			envAgentDir: process.env.PI_CODING_AGENT_DIR,
			sessionDir: ctx.sessionManager.getSessionDir(),
			customSessionDir: ctx.sessionManager.getCustomSessionDir() ?? null,
			usesDefaultSessionDir: ctx.sessionManager.usesDefaultSessionDir(),
		}));
	});
}
`,
			);
			writeFileSync(join(customAgentDir, "settings.json"), JSON.stringify({ defaultProjectTrust: "always" }));

			const savedEnvAgentDir = process.env[ENV_AGENT_DIR];
			process.env[ENV_AGENT_DIR] = ambientAgentDir;
			try {
				// Path B: SDK createAgentSession({ cwd, agentDir }) with ambient ENV_AGENT_DIR pointing elsewhere.
				const sessionInB = SessionManager.create(projectB, undefined, { agentDir: customAgentDir });
				sessionInB.appendMessage({ role: "user", content: "project b message", timestamp: 1 });
				const sessionBPath = requireDefined(sessionInB.getSessionFile(), "session B file");

				const runtime = await createAgentSessionRuntime(
					async ({ cwd, agentDir, sessionManager, sessionStartEvent }) => {
						const services = await createAgentSessionServices({
							cwd,
							agentDir,
							modelRuntime: h.session.modelRuntime,
						});
						return {
							...(await createAgentSessionFromServices({
								services,
								sessionManager,
								sessionStartEvent,
								model: h.getModel(),
							})),
							services,
							diagnostics: services.diagnostics,
						};
					},
					{
						cwd: projectA,
						agentDir: customAgentDir,
						sessionManager: (
							await createAgentSession({
								cwd: projectA,
								agentDir: customAgentDir,
								modelRuntime: h.session.modelRuntime,
								model: h.getModel(),
							})
						).session.sessionManager,
					},
				);
				try {
					expect(runtime.session.sessionManager.getSessionDir()).toBe(
						getDefaultSessionDirPath(projectA, customAgentDir),
					);
					expect(runtime.session.sessionManager.usesDefaultSessionDir()).toBe(true);
					expect(runtime.session.sessionManager.getCustomSessionDir()).toBeUndefined();

					const hold = await runtime.session.acquireWorkingSession({ entries: "inline" });
					hold.state.model = { provider: "anthropic", id: "claude-haiku-5-5" };
					requireDefined(hold.state.launch, "launch descriptor").offline = true;
					const statePath = join(h.tempDir, "working-session.json");
					writeFileSync(statePath, JSON.stringify(hold.state));
					await hold.release();
					expect(hold.state.usesDefaultSessionDir).toBe(true);

					// Switching cwd via switchSession + newSession must follow projectB under customAgentDir,
					// neither pinned to projectA nor redirected to ambientAgentDir.
					await runtime.switchSession(sessionBPath);
					await runtime.newSession();
					expect(runtime.session.sessionManager.getSessionDir()).toBe(
						getDefaultSessionDirPath(projectB, customAgentDir),
					);
					expect(runtime.session.sessionManager.usesDefaultSessionDir()).toBe(true);

					// Path A (SDK): openWorkingSession without ENV_AGENT_DIR honors saved.launch.agentDir.
					delete process.env[ENV_AGENT_DIR];
					const restoredSdk = openWorkingSession(hold.state);
					expect(restoredSdk.getSessionDir()).toBe(getDefaultSessionDirPath(projectA, customAgentDir));
					expect(restoredSdk.usesDefaultSessionDir()).toBe(true);

					// /resume list loaders and missing-cwd fork under custom agentDir with ENV_AGENT_DIR unset
					// must list and write into customAgentDir, never HOME's ~/.pi/agent.
					const fakeHome = join(h.tempDir, "fake-home");
					const savedHome = process.env.HOME;
					const restoreHome = () => {
						if (savedHome === undefined) {
							delete process.env.HOME;
						} else {
							process.env.HOME = savedHome;
						}
					};
					process.env.HOME = fakeHome;
					try {
						const projectBSummaries = await SessionManager.listSummaries(
							projectB,
							runtime.session.sessionManager.getCustomSessionDir(),
							undefined,
							undefined,
							{ agentDir: runtime.session.sessionManager.getAgentDir() },
						);
						expect(projectBSummaries.map((s) => s.path)).toEqual([sessionBPath]);
						const allSummaries = await SessionManager.listAllSummaries(
							runtime.session.sessionManager.getCustomSessionDir(),
							undefined,
							undefined,
							{ agentDir: runtime.session.sessionManager.getAgentDir() },
						);
						expect(allSummaries.map((s) => s.path)).toContain(sessionBPath);

						initTheme("dark");
						const hintContainer = new Container();
						await invokeInteractiveProtoMethod("maybeShowEmptySessionResumeHint", {
							options: {},
							sessionManager: runtime.session.sessionManager,
							session: runtime.session,
							isInitialized: true,
							isShuttingDown: false,
							pendingUserInputs: [],
							chatContainer: hintContainer,
							ui: { requestRender: () => undefined },
						});
						expect(hintContainer.children.flatMap((c) => c.render(160)).join("\n")).toContain(
							"1 saved session in this directory",
						);

						const missingCwdSession = join(h.tempDir, "orphan.jsonl");
						writeFileSync(
							missingCwdSession,
							`${JSON.stringify({ type: "session", version: 3, id: "orphan", timestamp: new Date().toISOString(), cwd: join(h.tempDir, "deleted-cwd") })}\n${JSON.stringify({ type: "message", id: "m1", parentId: null, timestamp: new Date().toISOString(), message: { role: "user", content: "orphan msg", timestamp: 1 } })}\n`,
						);
						const forkResult = await invokeInteractiveProtoMethod(
							"switchToForkedSession",
							{
								sessionManager: runtime.session.sessionManager,
								runtimeHost: runtime,
								createProjectTrustContext: () => undefined,
								showStatus: () => undefined,
							},
							[missingCwdSession, projectA],
						);
						expect(forkResult).toEqual({ cancelled: false });
						expect(runtime.session.sessionManager.getSessionDir()).toBe(
							getDefaultSessionDirPath(projectA, customAgentDir),
						);
						expect(
							requireDefined(runtime.session.sessionManager.getSessionFile(), "forked session file").startsWith(
								getDefaultSessionDirPath(projectA, customAgentDir),
							),
						).toBe(true);
						expect(existsSync(join(fakeHome, ".pi", "agent", "sessions"))).toBe(false);
					} finally {
						restoreHome();
					}

					// Path A (CLI): pi --working-session <path> without --agent-dir or ENV_AGENT_DIR.
					const env: NodeJS.ProcessEnv = {
						...process.env,
						HOME: join(h.tempDir, "fake-home"),
						PI_OFFLINE: "1",
					};
					delete env[ENV_AGENT_DIR];
					const rpcChild = spawn(
						process.execPath,
						["--import", resolverUrl, cliPath, "--working-session", statePath, "--mode", "rpc"],
						{ cwd: projectA, env, stdio: ["pipe", "pipe", "pipe"] },
					);
					let rpcStderr = "";
					rpcChild.stderr.on("data", (chunk: Buffer | string) => {
						rpcStderr += chunk.toString();
					});
					rpcChild.stdin.end();
					const rpcCode = await new Promise<number | null>((done) => {
						rpcChild.on("close", done);
					});
					expect(rpcCode, rpcStderr).toBe(0);
					const probed: unknown = JSON.parse(readFileSync(probeOutput, "utf8"));
					expect(probed).toEqual({
						envAgentDir: resolve(customAgentDir),
						sessionDir: getDefaultSessionDirPath(projectA, customAgentDir),
						customSessionDir: null,
						usesDefaultSessionDir: true,
					});
				} finally {
					await runtime.dispose();
				}
			} finally {
				if (savedEnvAgentDir === undefined) {
					delete process.env[ENV_AGENT_DIR];
				} else {
					process.env[ENV_AGENT_DIR] = savedEnvAgentDir;
				}
			}
		} finally {
			h.cleanup();
		}
	}, 20000);
});
