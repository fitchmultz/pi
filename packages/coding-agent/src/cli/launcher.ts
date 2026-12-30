import { type ChildProcess, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync, rmdirSync, rmSync, statSync } from "node:fs";
import { enableCompileCache } from "node:module";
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

export function getCliWorkerPath(launcherPath: string): string {
	return join(dirname(launcherPath), `cli-worker${extname(launcherPath)}`);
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
	if (!statSync(worker).isFile()) {
		throw new Error("Restart runtime must contain dist/bundle/cli-worker.js");
	}
	return worker;
}

/** Use the CLI parser's token boundaries; startup messages and attachments are never replayed. */
export function getRestartArgs(cliArgs: string[], extensions?: string[]): string[] {
	const agentDirArg = takeAgentDirArg(cliArgs);
	if (agentDirArg.kind === "error") {
		throw new Error(agentDirArg.message);
	}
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
		if (!replaced.has(option)) {
			result.push(...tokens);
		}
	});
	if (extensions) {
		result.push(...extensions.flatMap((path) => ["-e", path]));
	}
	return result;
}

interface Launch {
	worker: string;
	args: string[];
	pinnedWorker?: string;
}

// Readiness and timeout exclude each other. Exit intent can arrive in any phase.
type LaunchAttempt =
	| { kind: "starting"; deadline?: NodeJS.Timeout }
	| { kind: "timedOut"; kill?: NodeJS.Timeout }
	| { kind: "ready"; restart?: RestartWorkerRequest };

type RestartWorkerRequest = Extract<RestartWorkerMessage, { type: "pi:restart" }>;

interface WorkerExitResult {
	code: number | null;
	signal: NodeJS.Signals | null;
}

interface WorkerAttemptResult {
	result: WorkerExitResult;
	attempt: LaunchAttempt;
	exitIntent: boolean;
	completed: CompletedWorkingSession | undefined;
	startupStage: RestartStartupStage | undefined;
}

interface WorkerSpawnConfig {
	launch: Launch;
	launchId: string;
	workerId: string;
	env: NodeJS.ProcessEnv;
	execArgv: string[];
	invocationPath: string | undefined;
	handoff: RestartHandoff | undefined;
	startupTimeoutMs: number;
	exitPath: string | undefined;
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
		const char = text[i];
		if (quoted && char === "\\" && i + 1 < text.length) {
			current += text[++i];
		} else if (char === '"') {
			quoted = !quoted;
		} else if (char === " " && !quoted) {
			if (started) {
				args.push(current);
			}
			current = "";
			started = false;
			continue;
		} else {
			current += char;
		}
		started = true;
	}
	if (started) {
		args.push(current);
	}
	return args;
}

function readEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
	if (env[name] !== undefined) {
		return env[name];
	}
	for (const [key, value] of Object.entries(env)) {
		if (key.toUpperCase() === name) {
			return value;
		}
	}
	return undefined;
}

function isMaxSemiSpaceSizeToken(token: string): boolean {
	const eqIndex = token.indexOf("=");
	const flag = (eqIndex === -1 ? token : token.slice(0, eqIndex)).replaceAll("_", "-");
	return flag === "--max-semi-space-size";
}

function hasMaxSemiSpaceSizeFlag(args: readonly string[], nodeOptions: string | undefined): boolean {
	for (const arg of args) {
		if (arg === "--") {
			break;
		}
		if (isMaxSemiSpaceSizeToken(arg)) {
			return true;
		}
	}
	if (nodeOptions === undefined) {
		return false;
	}
	for (const token of splitNodeOptions(nodeOptions)) {
		if (isMaxSemiSpaceSizeToken(token)) {
			return true;
		}
	}
	return false;
}

function getWorkerExecArgv(execArgv: readonly string[], nodeOptions: string | undefined): string[] {
	if (typeof process.versions.bun === "string" || hasMaxSemiSpaceSizeFlag(execArgv, nodeOptions)) {
		return [...execArgv];
	}
	return [`--max-semi-space-size=${DEFAULT_WORKER_MAX_SEMI_SPACE_SIZE_MIB}`, ...execArgv];
}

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

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object";
}

function nonEmptyString(value: string | undefined): string | undefined {
	return value !== undefined && value !== "" ? value : undefined;
}

function getErrnoCode(error: unknown): string | undefined {
	if (isRecord(error) && typeof error.code === "string") {
		return error.code;
	}
	return undefined;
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
		const code = getErrnoCode(error);
		if (code !== "ENOENT" && code !== "ENOTEMPTY" && code !== "EEXIST") {
			throw error;
		}
	}
}

function trackRestartArtifact(restartArtifacts: Set<string>, path: string): void {
	// A worker can report a user-supplied path; only launcher-created native artifacts are ours to delete.
	if (isLauncherRestartArtifact(path)) {
		restartArtifacts.add(path);
	}
}

function clearRestartArtifacts(restartArtifacts: Set<string>): void {
	for (const path of restartArtifacts) {
		removeRestartArtifact(path);
	}
	restartArtifacts.clear();
}

function reportRecoveryArtifacts(restartArtifacts: Set<string>): void {
	// No worker consumed the handoff and no recovery remains; keep it for explicit recovery.
	for (const path of restartArtifacts) {
		if (!existsSync(path)) {
			continue;
		}
		console.error(
			`Restart recovery failed before Pi became ready. The complete private session state was kept at:\n${path}\nAfter fixing the startup failure, resume it with: pi --working-session "${path}"\nDelete that file and its directory after recovery.`,
		);
	}
	restartArtifacts.clear();
}

function buildWorkerEnv(config: WorkerSpawnConfig): NodeJS.ProcessEnv {
	const pinnedWorker = nonEmptyString(config.launch.pinnedWorker);
	return {
		...config.env,
		[MANAGED_CLI_ENV]: "1",
		[MANAGED_PROTOCOL_ENV]: MANAGED_PROTOCOL_VERSION,
		[WORKING_SESSION_LAUNCH_ENV]: config.launchId,
		[WORKING_SESSION_WORKER_ENV]: config.workerId,
		...(pinnedWorker === undefined && config.invocationPath !== undefined
			? {
					[MANAGED_INVOCATION_ENV]: config.invocationPath,
					[MANAGED_WORKER_ENV]: config.launch.worker,
				}
			: {}),
		...(config.handoff !== undefined ? { [RESTART_HANDOFF_ENV]: JSON.stringify(config.handoff) } : {}),
	};
}

function hasMatchingReceiptIdentity(
	value: Record<string, unknown>,
	expected: { path: string; pid: number; worker: string; launch: string },
): boolean {
	return (
		value.path === expected.path &&
		value.pid === expected.pid &&
		value.worker === expected.worker &&
		value.launch === expected.launch
	);
}

function parseCompletedWorkingSession(
	value: unknown,
	expected: { path: string; pid: number | undefined; worker: string; launch: string },
): CompletedWorkingSession | undefined {
	if (!isRecord(value) || expected.pid === undefined) {
		return undefined;
	}
	const target = { path: expected.path, pid: expected.pid, worker: expected.worker, launch: expected.launch };
	if (!hasMatchingReceiptIdentity(value, target)) {
		return undefined;
	}
	if (typeof value.digest !== "string" || !/^[a-f0-9]{64}$/.test(value.digest)) {
		return undefined;
	}
	if (typeof value.sessionId !== "string") {
		return undefined;
	}
	return { ...target, digest: value.digest, sessionId: value.sessionId };
}

function parseWorkerRestartMessage(value: Record<string, unknown>): RestartWorkerRequest | undefined {
	try {
		const session = value.session;
		if (!isRestartSession(session)) {
			return undefined;
		}
		assertPrivateFilePath(session.workingSession);
		if (!statSync(session.workingSession).isFile()) {
			return undefined;
		}
		return {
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
		return undefined;
	}
}

function nextStartupStage(stage: unknown, current: RestartStartupStage | undefined): RestartStartupStage | undefined {
	const next = RESTART_STARTUP_STAGES.find((candidate) => candidate === stage);
	if (next === undefined) {
		return undefined;
	}
	if (current === undefined || RESTART_STARTUP_STAGES.indexOf(next) > RESTART_STARTUP_STAGES.indexOf(current)) {
		return next;
	}
	return undefined;
}

function acknowledgeReady(current: ChildProcess): void {
	const accepted: RestartLauncherMessage = { type: "pi:accepted" };
	// A worker that is already exiting may have closed its channel; readiness stands either way.
	if (current.connected) {
		current.send(accepted, (error) => {
			if (error !== null) {
				return;
			}
		});
	}
}

function waitForWorkerExit(current: ChildProcess): Promise<WorkerExitResult> {
	return new Promise<WorkerExitResult>((resolvePromise) => {
		current.on("error", (error) => {
			console.error(`Pi worker failed to start: ${error.message}`);
			resolvePromise({ code: 1, signal: null });
		});
		current.on("close", (code, signal) => resolvePromise({ code, signal }));
	});
}

async function runWorkerAttempt(
	config: WorkerSpawnConfig,
	hooks: { isStopping: () => boolean; onChild: (child: ChildProcess | undefined) => void; onReady: () => void },
): Promise<WorkerAttemptResult> {
	const workerExecArgv = getWorkerExecArgv(config.execArgv, readEnv(config.env, "NODE_OPTIONS"));
	const current = spawn(process.execPath, [...workerExecArgv, config.launch.worker, ...config.launch.args], {
		stdio: ["inherit", "inherit", "inherit", "ipc"],
		env: buildWorkerEnv(config),
	});
	hooks.onChild(current);
	const state: {
		attempt: LaunchAttempt;
		exitIntent: boolean;
		completed: CompletedWorkingSession | undefined;
		startupStage: RestartStartupStage | undefined;
		startupStageProgress: number;
	} = {
		attempt: {
			kind: "starting",
			deadline:
				config.handoff !== undefined
					? setTimeout(() => {
							state.attempt = { kind: "timedOut", kill: setTimeout(() => current.kill("SIGKILL"), 2000) };
							current.kill("SIGTERM");
						}, config.startupTimeoutMs)
					: undefined,
		},
		exitIntent: false,
		completed: undefined,
		startupStage: undefined,
		startupStageProgress: 0,
	};
	const recordStartupStage = (stage: unknown): void => {
		if (state.attempt.kind !== "starting" || config.handoff === undefined) {
			return;
		}
		// A busy machine can take most of the startup budget before the first frame.
		// Only a strictly later milestone buys more time, never a repeated heartbeat.
		const next = nextStartupStage(stage, state.startupStage);
		if (next !== undefined) {
			state.startupStage = next;
			state.startupStageProgress = 0;
			state.attempt.deadline?.refresh();
		}
	};
	const recordStartupProgress = (stage: unknown, completed: unknown): void => {
		if (
			state.attempt.kind !== "starting" ||
			config.handoff === undefined ||
			typeof completed !== "number" ||
			!Number.isSafeInteger(completed) ||
			completed <= 0
		) {
			return;
		}
		const knownStage = RESTART_STARTUP_STAGES.find((candidate) => candidate === stage);
		if (knownStage === undefined) {
			return;
		}
		if (state.startupStage === undefined) {
			state.startupStage = knownStage;
			state.startupStageProgress = completed;
			state.attempt.deadline?.refresh();
			return;
		}
		const currentIndex = RESTART_STARTUP_STAGES.indexOf(state.startupStage);
		const nextIndex = RESTART_STARTUP_STAGES.indexOf(knownStage);
		if (nextIndex > currentIndex) {
			state.startupStage = knownStage;
			state.startupStageProgress = completed;
			state.attempt.deadline?.refresh();
		} else if (nextIndex === currentIndex && completed > state.startupStageProgress) {
			state.startupStageProgress = completed;
			state.attempt.deadline?.refresh();
		}
	};
	const recordCompleted = (value: unknown): void => {
		if (config.exitPath === undefined) {
			return;
		}
		const receipt = parseCompletedWorkingSession(value, {
			path: `${config.exitPath}.state`,
			pid: current.pid,
			worker: config.workerId,
			launch: config.launchId,
		});
		if (receipt !== undefined) {
			state.completed = receipt;
		}
	};
	const recordRestart = (value: Record<string, unknown>): void => {
		if (state.attempt.kind !== "ready") {
			return;
		}
		const restart = parseWorkerRestartMessage(value);
		if (restart !== undefined) {
			state.attempt.restart = restart;
		}
	};
	current.on("message", (value: unknown) => {
		if (!isRecord(value) || typeof value.type !== "string" || hooks.isStopping()) {
			return;
		}
		if (value.type === "pi:exit") {
			// Shutdown hooks may already have released owned work, so a declared exit stands past the deadline.
			state.exitIntent = true;
			state.attempt = stopTimer(state.attempt);
			return;
		}
		if (state.attempt.kind === "timedOut") {
			return;
		}
		switch (value.type) {
			case "pi:ready":
				if (state.attempt.kind === "starting") {
					clearTimeout(state.attempt.deadline);
					state.attempt = { kind: "ready" };
				}
				hooks.onReady();
				acknowledgeReady(current);
				break;
			case "pi:startup":
				recordStartupStage(value.stage);
				break;
			case "pi:startup-progress":
				recordStartupProgress(value.stage, value.completed);
				break;
			case "pi:completed":
				recordCompleted(value.completed);
				break;
			case "pi:restart":
				recordRestart(value);
				break;
			default:
				break;
		}
	});
	const result = await waitForWorkerExit(current);
	state.attempt = stopTimer(state.attempt);
	hooks.onChild(undefined);
	return {
		result,
		attempt: state.attempt,
		exitIntent: state.exitIntent,
		completed: state.completed,
		startupStage: state.startupStage,
	};
}

function resolveWorkerExitCode(result: WorkerExitResult, attempt: LaunchAttempt, exitIntent: boolean): number {
	if (result.signal !== null) {
		return 128 + constants.signals[result.signal];
	}
	if (attempt.kind === "timedOut" && !exitIntent) {
		return 1;
	}
	return result.code ?? 1;
}

function isCleanExit(result: WorkerExitResult): boolean {
	return result.code === 0 && result.signal === null;
}

function getRequestedRestart(outcome: WorkerAttemptResult): RestartWorkerRequest | undefined {
	if (outcome.attempt.kind === "ready" && isCleanExit(outcome.result)) {
		return outcome.attempt.restart;
	}
	return undefined;
}

function formatStartupFailure(
	attemptKind: LaunchAttempt["kind"],
	startupTimeoutMs: number,
	startupStage: RestartStartupStage | undefined,
): string {
	const outcome =
		attemptKind === "timedOut"
			? `made no startup progress within ${startupTimeoutMs / 1000} seconds`
			: "exited before becoming ready";
	const detail = startupStage !== undefined ? ` Last startup step: ${startupStage}.` : "";
	return `${outcome}.${detail}`;
}

function isCompletedArtifact(artifact: unknown, sessionId: string): boolean {
	if (!isRecord(artifact) || artifact.version !== 1) {
		return false;
	}
	return isRecord(artifact.header) && artifact.header.id === sessionId;
}

function writeCompletedExitArtifact(completed: CompletedWorkingSession, exitPath: string, launchId: string): void {
	assertPrivateFilePath(completed.path);
	assertPrivateFilePath(exitPath);
	// Native finalization owns the full codec; the launcher checks its exact identity and bytes.
	const hash = createHash("sha256");
	const artifact = readJsonFileSync(completed.path, hash);
	if (hash.digest("hex") !== completed.digest || !isCompletedArtifact(artifact, completed.sessionId)) {
		throw new Error("Native completed-exit artifact mismatch");
	}
	atomicWriteFileSync(
		exitPath,
		`${JSON.stringify({ version: 1, ...completed, launcherPid: process.pid, launcher: launchId })}\n`,
	);
}

function maybeWriteCompletedExit(outcome: WorkerAttemptResult, exitPath: string | undefined, launchId: string): void {
	if (
		outcome.attempt.kind === "ready" &&
		outcome.completed !== undefined &&
		isCleanExit(outcome.result) &&
		exitPath !== undefined
	) {
		writeCompletedExitArtifact(outcome.completed, exitPath, launchId);
	}
}

interface RestartTransition {
	launch: Launch;
	fallback: Launch | undefined;
	handoff: RestartHandoff;
}

interface SupervisorOptions {
	invocationPath?: string;
	startupTimeoutMs?: number;
	env?: NodeJS.ProcessEnv;
	execArgv?: string[];
}

interface SupervisorSettings {
	env: NodeJS.ProcessEnv;
	exitPath: string | undefined;
	invocationPath: string | undefined;
	startupTimeoutMs: number;
	execArgv: string[];
	launchId: string;
}

interface StopController {
	readonly signal: () => NodeJS.Signals | undefined;
	readonly set: (signal: NodeJS.Signals) => void;
}

function createStopController(): StopController {
	let stopping: NodeJS.Signals | undefined;
	return {
		signal: () => stopping,
		set: (signal) => {
			stopping = signal;
		},
	};
}

function createSupervisorSettings(options: SupervisorOptions): SupervisorSettings {
	const env = { ...(options.env ?? process.env) };
	const exitPath = nonEmptyString(env.PI_WORKING_SESSION_EXIT_PATH);
	if (exitPath !== undefined) {
		assertPrivateFilePath(exitPath);
		rmSync(exitPath, { force: true });
	}
	delete env[RESTART_SOCKET_ENV];
	delete env[RESTART_HANDOFF_ENV];
	delete env[MANAGED_CLI_ENV];
	delete env[MANAGED_INVOCATION_ENV];
	delete env[MANAGED_PROTOCOL_ENV];
	delete env[MANAGED_WORKER_ENV];
	return {
		env,
		exitPath,
		invocationPath: nonEmptyString(options.invocationPath),
		startupTimeoutMs: options.startupTimeoutMs ?? 60_000,
		execArgv: options.execArgv ?? process.execArgv,
		launchId: randomUUID(),
	};
}

function installSignalHandlers(
	getChild: () => ChildProcess | undefined,
	onSignal: (signal: NodeJS.Signals) => void,
): () => void {
	const signals: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];
	const removers = signals.map((signal) => {
		const handler = () => {
			onSignal(signal);
			const child = getChild();
			// The terminal already delivers SIGINT/SIGHUP to the foreground process group.
			if (signal === "SIGTERM") {
				child?.kill(signal);
			} else if (child !== undefined) {
				setTimeout(() => {
					if (child.exitCode === null && child.signalCode === null) {
						child.kill(signal);
					}
				}, 300).unref();
			}
		};
		process.on(signal, handler);
		return () => process.off(signal, handler);
	});
	const killChild = () => getChild()?.kill("SIGTERM");
	process.on("exit", killChild);
	return () => {
		for (const remove of removers) {
			remove();
		}
		process.off("exit", killChild);
	};
}

function resolveNextWorkerPath(
	pinnedWorker: string | undefined,
	invocationPath: string | undefined,
	currentWorker: string,
): string {
	if (pinnedWorker !== undefined) {
		return pinnedWorker;
	}
	if (invocationPath !== undefined) {
		return realpathSync(getCliWorkerPath(realpathSync(invocationPath)));
	}
	return currentWorker;
}

function prepareRestartTransition(
	launch: Launch,
	restart: RestartWorkerRequest,
	invocationPath: string | undefined,
): RestartTransition {
	const selection = ["--working-session", restart.session.workingSession];
	const previous: Launch = {
		...launch,
		args: [...getRestartArgs(launch.args), ...selection],
	};
	const handoff: RestartHandoff = {
		...restart.session,
		message: restart.request.message,
		extensions: restart.request.extensions,
	};
	try {
		const runtime = nonEmptyString(restart.request.runtime);
		const pinnedWorker = runtime !== undefined ? getRestartRuntimeWorker(runtime) : launch.pinnedWorker;
		const nextLaunch: Launch = {
			worker: resolveNextWorkerPath(pinnedWorker, invocationPath, launch.worker),
			args: [...getRestartArgs(launch.args, restart.request.extensions), ...selection],
			pinnedWorker,
		};
		console.error("Restarting Pi; resuming the same session.");
		return { launch: nextLaunch, fallback: previous, handoff };
	} catch (error) {
		const failure = `Could not select the updated runtime: ${error instanceof Error ? error.message : String(error)}`;
		console.error(failure);
		return { launch: previous, fallback: undefined, handoff: { ...handoff, failure, extensions: undefined } };
	}
}

function recoverFromStartupFailure(
	outcome: WorkerAttemptResult,
	state: { fallback: Launch | undefined; handoff: RestartHandoff | undefined },
	startupTimeoutMs: number,
	restartArtifacts: Set<string>,
): RestartTransition | undefined {
	if (outcome.attempt.kind === "ready" || state.handoff === undefined || outcome.exitIntent) {
		return undefined;
	}
	const detail = formatStartupFailure(outcome.attempt.kind, startupTimeoutMs, outcome.startupStage);
	if (state.fallback !== undefined) {
		const failure = `Updated Pi ${detail}`;
		console.error(`${failure} Returning to the previous launch configuration once.`);
		return {
			launch: state.fallback,
			fallback: undefined,
			handoff: { ...state.handoff, failure, extensions: undefined },
		};
	}
	console.error(`Previous Pi ${detail}`);
	reportRecoveryArtifacts(restartArtifacts);
	return undefined;
}

/** Only this parent replaces workers. Exits and signals do not implicitly request a restart. */
export async function superviseCli(worker: string, args: string[], options: SupervisorOptions = {}): Promise<number> {
	const resolvedWorker = realpathSync(worker);
	const settings = createSupervisorSettings(options);
	const restartArtifacts = new Set<string>();
	const stop = createStopController();
	let launch: Launch = { worker: resolvedWorker, args };
	let fallback: Launch | undefined;
	let handoff: RestartHandoff | undefined;
	let child: ChildProcess | undefined;
	const removeSignals = installSignalHandlers(() => child, stop.set);
	try {
		while (true) {
			const stoppingBeforeAttempt = stop.signal();
			if (stoppingBeforeAttempt !== undefined) {
				return 128 + constants.signals[stoppingBeforeAttempt];
			}
			const outcome = await runWorkerAttempt(
				{ ...settings, launch, workerId: randomUUID(), handoff },
				{
					isStopping: () => stop.signal() !== undefined,
					onChild: (nextChild) => {
						child = nextChild;
					},
					onReady: () => {
						fallback = undefined;
						clearRestartArtifacts(restartArtifacts);
					},
				},
			);
			const exitCode = resolveWorkerExitCode(outcome.result, outcome.attempt, outcome.exitIntent);
			if (stop.signal() !== undefined) {
				return exitCode;
			}
			const restart = getRequestedRestart(outcome);
			if (restart !== undefined) {
				trackRestartArtifact(restartArtifacts, restart.session.workingSession);
				({ launch, fallback, handoff } = prepareRestartTransition(launch, restart, settings.invocationPath));
				continue;
			}
			const recovery = recoverFromStartupFailure(
				outcome,
				{ fallback, handoff },
				settings.startupTimeoutMs,
				restartArtifacts,
			);
			if (recovery !== undefined) {
				({ launch, fallback, handoff } = recovery);
				continue;
			}
			maybeWriteCompletedExit(outcome, settings.exitPath, settings.launchId);
			return exitCode;
		}
	} finally {
		clearRestartArtifacts(restartArtifacts);
		removeSignals();
	}
}

const IN_PROCESS_SUBCOMMANDS = new Set(["auth", "install", "remove", "uninstall", "update", "list", "config", "mcp"]);

function hasArgBeforeSeparator(args: readonly string[], flag: string): boolean {
	for (const arg of args) {
		if (arg === "--") {
			return false;
		}
		if (arg === flag || arg.startsWith(`${flag}=`)) {
			return true;
		}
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
		const parsed: unknown = JSON.parse(readFileSync(packageJsonPath, "utf8").replace(/^\uFEFF/, ""));
		if (isRecord(parsed) && typeof parsed.version === "string" && parsed.version.length > 0) {
			return parsed.version;
		}
		return undefined;
	} catch {
		return undefined;
	}
}

function readLauncherVersion(invocationPath: string): string {
	const envDir = nonEmptyString(process.env.PI_PACKAGE_DIR);
	if (envDir !== undefined) {
		const envVersion = readVersionFromPackageJson(join(normalizePath(envDir), "package.json"));
		if (envVersion !== undefined) {
			return envVersion;
		}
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
		if (packageJsonPath === undefined) {
			continue;
		}
		const version = readVersionFromPackageJson(packageJsonPath);
		if (version !== undefined) {
			return version;
		}
	}
	return "0.0.0";
}

function isPureVersionArgs(args: readonly string[]): boolean {
	return args.length > 0 && args.every((arg) => arg === "--version" || arg === "-v");
}

function isNonDirectParsedArgs(parsed: ReturnType<typeof parseArgs>): boolean {
	return (
		parsed.mode !== undefined ||
		parsed.print === true ||
		parsed.workingSession !== undefined ||
		parsed.export !== undefined
	);
}

function getParsedCliAction(args: string[]): "none" | "version" | "build-info" | "run-cli" {
	const parsed = parseArgs(args);
	if (parsed.diagnostics.length > 0 || isNonDirectParsedArgs(parsed)) {
		return "none";
	}
	if (isPureVersionArgs(args)) {
		return "version";
	}
	if (args.length === 1 && parsed.buildInfo === true) {
		return "build-info";
	}
	if (parsed.buildInfo === true || parsed.help === true || parsed.listModels !== undefined) {
		return "run-cli";
	}
	return "none";
}

function getDirectCliAction(cliArgs: string[]): "none" | "version" | "build-info" | "run-cli" {
	if (
		nonEmptyString(process.env.PI_WORKING_SESSION_EXIT_PATH) !== undefined ||
		nonEmptyString(process.env.PI_WORKING_SESSION_SOCKET) !== undefined
	) {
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
	if (args.length > 0 && IN_PROCESS_SUBCOMMANDS.has(args[0])) {
		return "run-cli";
	}
	return getParsedCliAction(args);
}

function isCliRuntimeModule(value: unknown): value is { runCli: (args: string[]) => Promise<number> } {
	return isRecord(value) && typeof value.runCli === "function";
}

async function runCliInProcess(resolvedLauncherPath: string, cliArgs: string[]): Promise<number> {
	enableCompileCache();
	const runtimePath = getCliRuntimePath(resolvedLauncherPath);
	const runtimeModule: unknown = await import(pathToFileURL(runtimePath).href);
	if (!isCliRuntimeModule(runtimeModule)) {
		throw new Error(`CLI runtime module at ${runtimePath} does not export runCli`);
	}
	const code = await runtimeModule.runCli(cliArgs);
	return Number(process.exitCode ?? code);
}

async function runRestartSubcommand(args: string[]): Promise<number> {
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
	const socket = nonEmptyString(process.env[RESTART_SOCKET_ENV]);
	if (socket === undefined) {
		throw new Error("pi restart requires a managed interactive Pi session; run it from that Pi's shell tool.");
	}
	const request = parseRestartCommand(args.slice(1), process.cwd());
	request.sessionId = process.env.PI_SESSION_ID;
	console.log(await requestRestart(socket, request));
	return 0;
}

export async function runCliLauncher(
	cliArgs: string[],
	launcherPath: string,
	options: { onSupervise?: () => void } = {},
): Promise<number> {
	const agentDirArg = takeAgentDirArg(cliArgs, "restart");
	if (agentDirArg.kind === "ok" && agentDirArg.args[0] === "restart") {
		return runRestartSubcommand(agentDirArg.args);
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
