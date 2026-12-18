import { type ChildProcess, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync, rmdirSync, rmSync, statSync } from "node:fs";
import { enableCompileCache, getCompileCacheDir, constants as moduleConstants } from "node:module";
import { constants } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getBuildInfo } from "../config.ts";
import { assertPrivateFilePath, atomicWriteFileSync } from "../utils/atomic-file.ts";
import { normalizePath } from "../utils/paths.ts";
import { readJsonFileSync } from "../utils/streaming-file.ts";
import { takeAgentDirArg } from "./agent-dir-arg.ts";
import { parseArgs } from "./args.ts";
import {
	type CompletedWorkingSession,
	isRestartSession,
	MANAGED_CLI_ENV,
	MANAGED_INVOCATION_ENV,
	MANAGED_PROTOCOL_ENV,
	MANAGED_PROTOCOL_VERSION,
	MANAGED_WORKER_ENV,
	parseRestartCommand,
	parseRestartRequest,
	RESTART_HANDOFF_ENV,
	RESTART_SOCKET_ENV,
	RESTART_STARTUP_STAGES,
	type RestartHandoff,
	type RestartLauncherMessage,
	type RestartStartupStage,
	type RestartWorkerMessage,
	requestRestart,
	WORKING_SESSION_LAUNCH_ENV,
	WORKING_SESSION_WORKER_ENV,
} from "./restart-protocol.ts";

interface Launch {
	worker: string;
	args: string[];
	pinnedWorker?: string;
}

// Cap each worker's V8 nursery semi-space at 8 MiB (16 MiB total nursery) unless the caller configured it.
// Node's default on >=16 GiB 64-bit hosts grows to 64 MiB x 2 = 128 MiB during session JSONL parsing and keeps it resident.
const DEFAULT_WORKER_MAX_SEMI_SPACE_SIZE_MIB = 8;

/**
 * Split `NODE_OPTIONS` as Node splits it: on spaces outside double quotes, with backslash escapes inside double quotes.
 */
function splitNodeOptions(text: string): string[] {
	const args: string[] = [];
	let current = "";
	let quoted = false;
	let started = false;
	for (let i = 0; i < text.length; i++) {
		const char = text[i]!;
		if (quoted && char === "\\" && i + 1 < text.length) current += text[++i];
		else if (char === '"') quoted = !quoted;
		else if (char === " " && !quoted) {
			if (started) args.push(current);
			current = "";
			started = false;
			continue;
		} else current += char;
		started = true;
	}
	if (started) args.push(current);
	return args;
}

function readEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
	if (env[name] !== undefined) return env[name];
	for (const [key, value] of Object.entries(env)) {
		if (key.toUpperCase() === name) return value;
	}
	return undefined;
}

function getWorkerCompileCacheDir(env: NodeJS.ProcessEnv): string | undefined {
	if (readEnv(env, "NODE_DISABLE_COMPILE_CACHE") !== undefined) return undefined;
	if (readEnv(env, "NODE_COMPILE_CACHE")) return undefined;
	const result = enableCompileCache();
	const { ENABLED, ALREADY_ENABLED } = moduleConstants.compileCacheStatus;
	if ((result.status !== ENABLED && result.status !== ALREADY_ENABLED) || !result.directory) {
		return undefined;
	}
	// When compile cache was already enabled in this process, Node returns the versioned
	// subdirectory (<base>/<version-tag>) equal to getCompileCacheDir(). Passing that as
	// NODE_COMPILE_CACHE would double-nest the version tag in the child, so unwrap to the
	// base directory.
	const activeDir = getCompileCacheDir();
	return activeDir && result.directory === activeDir ? dirname(result.directory) : result.directory;
}

function isMaxSemiSpaceSizeToken(token: string): boolean {
	const eqIndex = token.indexOf("=");
	const flag = (eqIndex === -1 ? token : token.slice(0, eqIndex)).replaceAll("_", "-");
	return flag === "--max-semi-space-size";
}

function hasMaxSemiSpaceSizeFlag(args: readonly string[], nodeOptions: string | undefined): boolean {
	for (const arg of args) {
		if (arg === "--") break;
		if (isMaxSemiSpaceSizeToken(arg)) return true;
	}
	if (nodeOptions === undefined) return false;
	for (const token of splitNodeOptions(nodeOptions)) {
		if (isMaxSemiSpaceSizeToken(token)) return true;
	}
	return false;
}

function getWorkerExecArgv(execArgv: readonly string[], nodeOptions: string | undefined): string[] {
	if (typeof process.versions.bun === "string" || hasMaxSemiSpaceSizeFlag(execArgv, nodeOptions)) {
		return [...execArgv];
	}
	return [`--max-semi-space-size=${DEFAULT_WORKER_MAX_SEMI_SPACE_SIZE_MIB}`, ...execArgv];
}

// Readiness and timeout exclude each other. Exit intent can arrive in any phase.
type LaunchAttempt =
	| { kind: "starting"; deadline?: NodeJS.Timeout }
	| { kind: "timedOut"; kill?: NodeJS.Timeout }
	| { kind: "ready"; restart?: Extract<RestartWorkerMessage, { type: "pi:restart" }> };

/** Cancels the pending startup deadline or kill escalation and returns the same phase without it. */
function stopTimer(attempt: LaunchAttempt): LaunchAttempt {
	switch (attempt.kind) {
		case "starting":
			clearTimeout(attempt.deadline);
			return { kind: "starting" };
		case "timedOut":
			clearTimeout(attempt.kill);
			return { kind: "timedOut" };
		case "ready":
			return attempt;
	}
}

function isLauncherRestartArtifact(path: string): boolean {
	return basename(path) === "working-session.json" && basename(dirname(path)).startsWith("pi-restart-state-");
}

/** Takes only paths that passed {@link isLauncherRestartArtifact}: the launcher tracks no others. */
function removeRestartArtifact(path: string): void {
	rmSync(path, { force: true });
	// Only remove the empty native artifact directory, never recursively delete an IPC path.
	try {
		rmdirSync(dirname(path));
	} catch (error) {
		if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
	}
}

export function getCliWorkerPath(launcherPath: string): string {
	return join(
		dirname(launcherPath),
		basename(launcherPath) === "cli.js" ? "cli-worker.js" : `cli${extname(launcherPath)}`,
	);
}

export function getCliRuntimePath(launcherPath: string): string {
	return join(
		dirname(launcherPath),
		basename(launcherPath) === "cli.js" ? "cli-runtime.js" : `cli${extname(launcherPath)}`,
	);
}

/** Also used by the fork installer's runtime smoke test. */
export function getRestartRuntimeWorker(runtime: string): string {
	const worker = realpathSync(join(runtime, "dist", "bundle", "cli-worker.js"));
	if (!statSync(worker).isFile()) throw new Error("Restart runtime must contain dist/bundle/cli-worker.js");
	return worker;
}

/** Use the CLI parser's token boundaries; startup messages and attachments are never replayed. */
export function getRestartArgs(cliArgs: string[], extensions?: string[]): string[] {
	const agentDirArg = takeAgentDirArg(cliArgs);
	if (agentDirArg.kind === "error") throw new Error(agentDirArg.message);
	const { args, agentDir } = agentDirArg;
	const result = agentDir === undefined ? [] : ["--agent-dir", agentDir];
	const replaced = new Set([
		"--session",
		"--session-id",
		"--no-session",
		"--continue",
		"-c",
		"--resume",
		"-r",
		"--fork",
		"--name",
		"-n",
		"--thinking",
		"--working-session",
	]);
	// The resumed session restores its current model; a runtime --api-key still needs the launch model.
	if (parseArgs(args).apiKey === undefined) {
		replaced.add("--model");
		replaced.add("--provider");
	}
	if (extensions) {
		replaced.add("--extension");
		replaced.add("-e");
	}
	parseArgs(args, (option, tokens) => {
		if (!replaced.has(option)) result.push(...tokens);
	});
	if (extensions) result.push(...extensions.flatMap((path) => ["-e", path]));
	return result;
}

/** Only this parent replaces workers. Exits and signals do not implicitly request a restart. */
export async function superviseCli(
	worker: string,
	args: string[],
	options: { invocationPath?: string; startupTimeoutMs?: number; env?: NodeJS.ProcessEnv; execArgv?: string[] } = {},
): Promise<number> {
	let launch: Launch = { worker: realpathSync(worker), args };
	let fallback: Launch | undefined;
	let handoff: RestartHandoff | undefined;
	let child: ChildProcess | undefined;
	let stopping: NodeJS.Signals | undefined;
	const restartArtifacts = new Set<string>();
	const env = { ...(options.env ?? process.env) };
	const launchId = randomUUID();
	const exitPath = env.PI_WORKING_SESSION_EXIT_PATH;
	if (exitPath) {
		assertPrivateFilePath(exitPath);
		rmSync(exitPath, { force: true });
	}
	delete env[RESTART_SOCKET_ENV];
	delete env[RESTART_HANDOFF_ENV];
	delete env[MANAGED_CLI_ENV];
	delete env[MANAGED_INVOCATION_ENV];
	delete env[MANAGED_PROTOCOL_ENV];
	delete env[MANAGED_WORKER_ENV];
	const workerCompileCacheDir = getWorkerCompileCacheDir(env);
	if (workerCompileCacheDir) {
		for (const key of Object.keys(env)) {
			if (key.toUpperCase() === "NODE_COMPILE_CACHE") delete env[key];
		}
		env.NODE_COMPILE_CACHE = workerCompileCacheDir;
	}
	const signals: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];
	const removers = signals.map((signal) => {
		const handler = () => {
			stopping = signal;
			// The terminal already delivers SIGINT/SIGHUP to the foreground process group.
			if (signal === "SIGTERM") {
				child?.kill(signal);
			} else if (child) {
				const target = child;
				setTimeout(() => {
					if (target.exitCode === null && target.signalCode === null) {
						target.kill(signal);
					}
				}, 300).unref();
			}
		};
		process.on(signal, handler);
		return () => process.off(signal, handler);
	});
	const killChild = () => child?.kill("SIGTERM");
	process.on("exit", killChild);
	try {
		while (!stopping) {
			let exitIntent = false;
			const workerId = randomUUID();
			let completed: CompletedWorkingSession | undefined;
			let startupStage: RestartStartupStage | undefined;
			const workerExecArgv = getWorkerExecArgv(options.execArgv ?? process.execArgv, readEnv(env, "NODE_OPTIONS"));
			child = spawn(process.execPath, [...workerExecArgv, launch.worker, ...launch.args], {
				stdio: ["inherit", "inherit", "inherit", "ipc"],
				env: {
					...env,
					[MANAGED_CLI_ENV]: "1",
					[MANAGED_PROTOCOL_ENV]: MANAGED_PROTOCOL_VERSION,
					[WORKING_SESSION_LAUNCH_ENV]: launchId,
					[WORKING_SESSION_WORKER_ENV]: workerId,
					...(!launch.pinnedWorker && options.invocationPath
						? {
								[MANAGED_INVOCATION_ENV]: options.invocationPath,
								[MANAGED_WORKER_ENV]: launch.worker,
							}
						: {}),
					...(handoff ? { [RESTART_HANDOFF_ENV]: JSON.stringify(handoff) } : {}),
				},
			});
			const current = child;
			let attempt: LaunchAttempt = {
				kind: "starting",
				deadline: handoff
					? setTimeout(() => {
							attempt = { kind: "timedOut", kill: setTimeout(() => current.kill("SIGKILL"), 2000) };
							current.kill("SIGTERM");
						}, options.startupTimeoutMs ?? 60_000)
					: undefined,
			};
			current.on("message", (value: unknown) => {
				if (!value || typeof value !== "object" || !("type" in value) || stopping) return;
				if (value.type === "pi:exit") {
					// Shutdown hooks may already have released owned work, so a declared exit stands past the deadline.
					exitIntent = true;
					attempt = stopTimer(attempt);
					return;
				}
				if (attempt.kind === "timedOut") return;
				if (value.type === "pi:ready") {
					if (attempt.kind === "starting") {
						clearTimeout(attempt.deadline);
						attempt = { kind: "ready" };
					}
					fallback = undefined;
					for (const path of restartArtifacts) removeRestartArtifact(path);
					restartArtifacts.clear();
					const accepted: RestartLauncherMessage = { type: "pi:accepted" };
					// A worker that is already exiting may have closed its channel; readiness stands either way.
					if (current.connected) current.send(accepted, () => {});
				} else if (value.type === "pi:startup" && attempt.kind === "starting" && handoff && "stage" in value) {
					// A busy machine can take most of the startup budget before the first frame.
					// Only a strictly later milestone buys more time, never a repeated heartbeat.
					const next = RESTART_STARTUP_STAGES.find((stage) => stage === value.stage);
					if (
						next &&
						(!startupStage || RESTART_STARTUP_STAGES.indexOf(next) > RESTART_STARTUP_STAGES.indexOf(startupStage))
					) {
						startupStage = next;
						attempt.deadline?.refresh();
					}
				} else if (value.type === "pi:completed" && exitPath && "completed" in value) {
					const receipt = value.completed;
					if (
						receipt &&
						typeof receipt === "object" &&
						"path" in receipt &&
						receipt.path === `${exitPath}.state` &&
						"digest" in receipt &&
						typeof receipt.digest === "string" &&
						/^[a-f0-9]{64}$/.test(receipt.digest) &&
						"sessionId" in receipt &&
						typeof receipt.sessionId === "string" &&
						"pid" in receipt &&
						receipt.pid === current.pid &&
						"worker" in receipt &&
						receipt.worker === workerId &&
						"launch" in receipt &&
						receipt.launch === launchId
					)
						completed = receipt as CompletedWorkingSession;
				} else if (
					value.type === "pi:restart" &&
					attempt.kind === "ready" &&
					"session" in value &&
					"request" in value
				) {
					try {
						const session = value.session;
						if (!isRestartSession(session)) return;
						assertPrivateFilePath(session.workingSession);
						if (!statSync(session.workingSession).isFile()) return;
						attempt.restart = {
							type: "pi:restart",
							session: {
								sessionFile: session.sessionFile,
								sessionId: session.sessionId,
								workingSession: session.workingSession,
							},
							request: parseRestartRequest(value.request),
						};
					} catch {
						/* Ignore malformed IPC from a worker. */
					}
				}
			});
			const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolvePromise) => {
				current.on("error", (error) => {
					console.error(`Pi worker failed to start: ${error.message}`);
					resolvePromise({ code: 1, signal: null });
				});
				current.on("close", (code, signal) => resolvePromise({ code, signal }));
			});
			attempt = stopTimer(attempt);
			child = undefined;
			const exitCode = result.signal
				? 128 + constants.signals[result.signal]
				: attempt.kind === "timedOut" && !exitIntent
					? 1
					: (result.code ?? 1);
			if (stopping) return exitCode;
			if (attempt.kind === "ready" && attempt.restart && result.code === 0 && !result.signal) {
				const { restart } = attempt;
				// A worker can report a user-supplied path; only launcher-created native artifacts are ours to delete.
				if (isLauncherRestartArtifact(restart.session.workingSession))
					restartArtifacts.add(restart.session.workingSession);
				const selection = ["--working-session", restart.session.workingSession];
				const previous: Launch = {
					...launch,
					args: [...getRestartArgs(launch.args), ...selection],
				};
				handoff = { ...restart.session, message: restart.request.message, extensions: restart.request.extensions };
				try {
					const pinnedWorker = restart.request.runtime
						? getRestartRuntimeWorker(restart.request.runtime)
						: launch.pinnedWorker;
					launch = {
						worker:
							pinnedWorker ??
							(options.invocationPath
								? realpathSync(getCliWorkerPath(realpathSync(options.invocationPath)))
								: launch.worker),
						args: [...getRestartArgs(launch.args, restart.request.extensions), ...selection],
						pinnedWorker,
					};
					fallback = previous;
					console.error("Restarting Pi; resuming the same session.");
				} catch (error) {
					launch = previous;
					fallback = undefined;
					handoff.failure = `Could not select the updated runtime: ${error instanceof Error ? error.message : String(error)}`;
					console.error(handoff.failure);
				}
				continue;
			}
			if (attempt.kind !== "ready" && handoff && !exitIntent) {
				const outcome =
					attempt.kind === "timedOut"
						? `made no startup progress within ${(options.startupTimeoutMs ?? 60_000) / 1000} seconds`
						: "exited before becoming ready";
				const detail = startupStage ? ` Last startup step: ${startupStage}.` : "";
				if (fallback) {
					const failure = `Updated Pi ${outcome}.${detail}`;
					console.error(`${failure} Returning to the previous launch configuration once.`);
					launch = fallback;
					fallback = undefined;
					handoff = { ...handoff, failure, extensions: undefined };
					continue;
				}
				console.error(`Previous Pi ${outcome}.${detail}`);
				// No worker consumed the handoff and no recovery remains; keep it for explicit recovery.
				for (const path of restartArtifacts) {
					if (!existsSync(path)) continue;
					console.error(
						`Restart recovery failed before Pi became ready. The complete private session state was kept at:\n${path}\nAfter fixing the startup failure, resume it with: pi --working-session "${path}"\nDelete that file and its directory after recovery.`,
					);
				}
				restartArtifacts.clear();
			}
			if (attempt.kind === "ready" && completed && result.code === 0 && !result.signal && exitPath) {
				assertPrivateFilePath(completed.path);
				assertPrivateFilePath(exitPath);
				// Native finalization owns the full codec; the launcher checks its exact identity and bytes.
				const hash = createHash("sha256");
				const artifact = readJsonFileSync(completed.path, hash);
				if (
					hash.digest("hex") !== completed.digest ||
					!artifact ||
					typeof artifact !== "object" ||
					!("version" in artifact) ||
					artifact.version !== 1 ||
					!("header" in artifact) ||
					!artifact.header ||
					typeof artifact.header !== "object" ||
					!("id" in artifact.header) ||
					artifact.header.id !== completed.sessionId
				)
					throw new Error("Native completed-exit artifact mismatch");
				atomicWriteFileSync(
					exitPath,
					`${JSON.stringify({ version: 1, ...completed, launcherPid: process.pid, launcher: launchId })}\n`,
				);
			}
			return exitCode;
		}
		return stopping ? 128 + constants.signals[stopping] : 1;
	} finally {
		for (const path of restartArtifacts) removeRestartArtifact(path);
		for (const remove of removers) remove();
		process.off("exit", killChild);
	}
}

const IN_PROCESS_SUBCOMMANDS = new Set(["auth", "install", "remove", "uninstall", "update", "list", "config", "mcp"]);

function hasArgBeforeSeparator(args: readonly string[], flag: string): boolean {
	for (const arg of args) {
		if (arg === "--") return false;
		if (arg === flag || arg.startsWith(`${flag}=`)) return true;
	}
	return false;
}

function findPackageJsonPath(startDir: string): string | undefined {
	let dir = startDir;
	while (dir !== dirname(dir)) {
		const candidate = join(dir, "package.json");
		if (existsSync(candidate)) {
			const parent = dirname(dir);
			// build:binary places Bun metadata inside dist/; keep resolving to the package root.
			if (basename(dir) === "dist" && existsSync(join(parent, "package.json"))) {
				return join(parent, "package.json");
			}
			return candidate;
		}
		dir = dirname(dir);
	}
	return undefined;
}

function readVersionFromPackageJson(packageJsonPath: string): string | undefined {
	try {
		const parsed = JSON.parse(readFileSync(packageJsonPath, "utf8").replace(/^\uFEFF/, "")) as { version?: unknown };
		return typeof parsed.version === "string" && parsed.version.length > 0 ? parsed.version : undefined;
	} catch {
		return undefined;
	}
}

function readLauncherVersion(invocationPath: string): string {
	const envDir = process.env.PI_PACKAGE_DIR;
	if (envDir) {
		const envVersion = readVersionFromPackageJson(join(normalizePath(envDir), "package.json"));
		if (envVersion) return envVersion;
	}
	const startDirs: string[] = [];
	try {
		startDirs.push(dirname(realpathSync(invocationPath)));
	} catch {
		startDirs.push(dirname(invocationPath));
	}
	startDirs.push(dirname(fileURLToPath(import.meta.url)));
	for (const startDir of startDirs) {
		const packageJsonPath = findPackageJsonPath(startDir);
		if (!packageJsonPath) continue;
		const version = readVersionFromPackageJson(packageJsonPath);
		if (version) return version;
	}
	return "0.0.0";
}

function isPureVersionArgs(args: readonly string[]): boolean {
	return args.length > 0 && args.every((arg) => arg === "--version" || arg === "-v");
}

function getDirectCliAction(cliArgs: string[]): "none" | "version" | "build-info" | "run-cli" {
	if (process.env.PI_WORKING_SESSION_EXIT_PATH || process.env.PI_WORKING_SESSION_SOCKET) {
		return "none";
	}
	const agentDirArg = takeAgentDirArg(cliArgs);
	if (agentDirArg.kind === "error") {
		return "none";
	}
	const { args } = agentDirArg;
	if (hasArgBeforeSeparator(args, "--working-session") || hasArgBeforeSeparator(args, "--export")) {
		return "none";
	}
	if (args.length > 0 && IN_PROCESS_SUBCOMMANDS.has(args[0]!)) {
		return "run-cli";
	}
	const parsed = parseArgs(args);
	if (parsed.diagnostics.length > 0) {
		return "none";
	}
	if (
		parsed.mode !== undefined ||
		parsed.print ||
		parsed.workingSession !== undefined ||
		parsed.export !== undefined
	) {
		return "none";
	}
	if (isPureVersionArgs(args)) {
		return "version";
	}
	if (args.length === 1 && parsed.buildInfo) return "build-info";
	if (parsed.buildInfo || parsed.help || parsed.listModels !== undefined) {
		return "run-cli";
	}
	return "none";
}

async function runCliInProcess(resolvedLauncherPath: string, cliArgs: string[]): Promise<number> {
	enableCompileCache();
	const runtimePath = getCliRuntimePath(resolvedLauncherPath);
	const runtimeModule = (await import(pathToFileURL(runtimePath).href)) as {
		runCli: (args: string[]) => Promise<number>;
	};
	const code = await runtimeModule.runCli(cliArgs);
	return Number(process.exitCode ?? code);
}

export async function runCliLauncher(
	cliArgs: string[],
	launcherPath: string,
	options: { onSupervise?: () => void } = {},
): Promise<number> {
	const agentDirArg = takeAgentDirArg(cliArgs, "restart");
	if (agentDirArg.kind === "ok" && agentDirArg.args[0] === "restart") {
		const { args } = agentDirArg;
		if (args.length === 2 && (args[1] === "--help" || args[1] === "-h")) {
			console.log(`Usage: pi restart [--message <text>] [-e <extension> ...] [--runtime <package-dir>]
Queue a restart from a managed interactive Pi shell tool; activation waits for final idle.
  --message <text>         Send a shell continuation once after startup as a visible custom message.
  -e, --extension <path>   Replace explicit extensions; omit to preserve them.
  --runtime <dir>          Pin dist/bundle/cli-worker.js for later restarts.
  -h, --help              Show this help.
Without --runtime, keep a pin or re-resolve the original invocation symlink.
Keep the previous runtime and extensions intact for one-shot startup rollback.
Examples:
  pi restart --message "Verify the change and continue"
  pi restart -e /staged/extension.ts --runtime /staged/pi-coding-agent
Exit codes: 0 = queued (or help); 1 = invalid options, unavailable session, or refused request.`);
			return 0;
		}
		const socket = process.env[RESTART_SOCKET_ENV];
		if (!socket)
			throw new Error("pi restart requires a managed interactive Pi session; run it from that Pi's shell tool.");
		const request = parseRestartCommand(args.slice(1), process.cwd());
		request.sessionId = process.env.PI_SESSION_ID;
		console.log(await requestRestart(socket, request));
		return 0;
	}
	const invocationPath = resolve(launcherPath);
	const action = getDirectCliAction(cliArgs);
	if (action === "version") {
		console.log(readLauncherVersion(invocationPath));
		return 0;
	}
	if (action === "build-info") {
		console.log(JSON.stringify(getBuildInfo(), null, 2));
		return 0;
	}
	const resolvedLauncherPath = realpathSync(invocationPath);
	if (action === "run-cli") {
		return runCliInProcess(resolvedLauncherPath, cliArgs);
	}
	options.onSupervise?.();
	return superviseCli(getCliWorkerPath(resolvedLauncherPath), cliArgs, { invocationPath });
}
