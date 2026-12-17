/**
 * Main entry point for the coding agent CLI.
 *
 * This file handles CLI argument parsing and translates them into
 * createAgentSession() options. The SDK does the heavy lifting.
 */

import { createInterface } from "node:readline";
import type { ImageContent } from "@earendil-works/pi-ai";
import { setCapabilityOverrides, takeProgramResumeToken } from "@earendil-works/pi-tui";
import chalk from "chalk";
import { applyAgentDirArg } from "./cli/agent-dir-arg.ts";
import { type Args, type Mode, normalizeSessionName, parseArgs, printHelp } from "./cli/args.ts";
import {
	type AuthCheckResult,
	checkProviderAuth,
	createAuthCheckModelRuntime,
	getProviderCredential,
} from "./cli/auth-check.ts";
import {
	type AuthCommand,
	AuthCommandError,
	getAuthCommandName,
	getAuthCommandUsage,
	isAuthCommandHelp,
	parseAuthCommand,
	printAuthCommandHelp,
	validateAuthCommandArgs,
} from "./cli/auth-command.ts";
import { runAuthLogin } from "./cli/auth-login.ts";
import { runAuthLogout } from "./cli/auth-logout.ts";
import { createProcessLoginTerminal } from "./cli/auth-terminal.ts";
import { resolveCredentialForPrint } from "./cli/credential-print.ts";
import { processFileArguments } from "./cli/file-processor.ts";
import { buildInitialMessage } from "./cli/initial-message.ts";
import { listModels } from "./cli/list-models.ts";
import { createProjectTrustContext } from "./cli/project-trust.ts";
import { parseRestartHandoff, RESTART_HANDOFF_ENV, reportRestartStartup } from "./cli/restart-protocol.ts";
import { selectSession } from "./cli/session-picker.ts";
import { shouldRunFirstTimeSetup, showFirstTimeSetup, showStartupSelector } from "./cli/startup-ui.ts";
import { consumeWorkingSessionEnvironment, startWorkingSessionControl } from "./cli/working-session-control.ts";
import {
	APP_NAME,
	ENV_AGENT_DIR,
	ENV_SESSION_DIR,
	expandTildePath,
	getAgentDir,
	getBuildInfo,
	getPackageDir,
	VERSION,
} from "./config.ts";
import { type CreateAgentSessionRuntimeFactory, createAgentSessionRuntime } from "./core/agent-session-runtime.ts";
import {
	type AgentSessionRuntimeDiagnostic,
	createAgentSessionServices,
	createSessionFromPreparedServices,
} from "./core/agent-session-services.ts";
import { formatNoModelsAvailableMessage } from "./core/auth-guidance.ts";
import { AuthStorage, ReadOnlyAuthStorage } from "./core/auth-storage.ts";
import { exportFromFile } from "./core/export-html/index.ts";
import type { InlineExtension } from "./core/extensions/types.ts";
import { applyHttpProxySettings, configureHttpDispatcher } from "./core/http-dispatcher.ts";
import {
	resolveCliModel,
	resolveModelScopeWithDiagnostics,
	type ScopedModel,
	selectScopedInitialModel,
} from "./core/model-resolver.ts";
import { ModelRuntime } from "./core/model-runtime.ts";
import { restoreStdout, takeOverStdout } from "./core/output-guard.ts";
import type { ProgressEvent } from "./core/package-manager.ts";
import { type AppMode, resolveProjectTrusted } from "./core/project-trust.ts";
import type { CreateAgentSessionOptions } from "./core/sdk.ts";
import {
	formatMissingSessionCwdPrompt,
	getMissingSessionCwdIssue,
	getMissingSessionCwdOptions,
	MissingSessionCwdError,
} from "./core/session-cwd.ts";
import { parseByteSize } from "./core/session-export.ts";
import {
	assertValidSessionId,
	listAllSessionSummaries,
	listProjectSessionSummaries,
	SessionManager,
} from "./core/session-manager.ts";
import { collectSettingsDiagnostics, deduplicateDiagnostics } from "./core/settings-diagnostics.ts";
import { SettingsManager } from "./core/settings-manager.ts";
import { BUILTIN_PATH_PREFIX } from "./core/source-info.ts";
import { printTimings, resetTimings, time } from "./core/timings.ts";
import { hasTrustRequiringProjectResources, ProjectTrustStore } from "./core/trust-manager.ts";
import { openAdmittedWorkingSession, resolveWorkingSession } from "./core/working-session.ts";
import { builtInExtensions } from "./extensions/index.ts";
import { loadMcpCommand } from "./extensions/mcp/cli.lazy.ts";
import restartExtension, { createManagedRestart } from "./extensions/restart/index.ts";
import { runMigrations, showDeprecationWarnings } from "./migrations.ts";
import { writeDiagnosticsToStderr } from "./modes/diagnostics-stderr.ts";
import { InteractiveMode, runPrintMode, runRpcMode } from "./modes/index.ts";
import { initTheme, setThemeJsonValidator, stopThemeWatcher } from "./modes/interactive/theme/theme.ts";
import { validateThemeJson } from "./modes/interactive/theme/theme-schema.ts";
import { cleanupManagedInstall, handleConfigCommand, handlePackageCommand } from "./package-manager-cli.ts";
import { isEnvFlagEnabled, isOfflineModeEnabled } from "./utils/env-flags.ts";
import { isLocalPath, normalizePath, pathsEqual, resolvePath } from "./utils/paths.ts";
import { cleanupWindowsSelfUpdateQuarantine } from "./utils/windows-self-update.ts";

const EXTENSION_LOAD_FAILURE_HINT = `Hint: Start without extensions using "${APP_NAME} -ne".`;

/**
 * Read all content from piped stdin.
 * Returns undefined if stdin is a TTY (interactive terminal).
 */
async function readPipedStdin(): Promise<string | undefined> {
	// If stdin is a TTY, we're running interactively - don't read stdin
	if (process.stdin.isTTY) {
		return undefined;
	}

	return new Promise((resolve) => {
		let data = "";
		process.stdin.setEncoding("utf8");
		process.stdin.on("data", (chunk) => {
			data += chunk;
		});
		process.stdin.on("end", () => {
			resolve(data.trim() || undefined);
		});
		process.stdin.resume();
	});
}

function resolveAppMode(parsed: Args, stdinIsTTY: boolean, stdoutIsTTY: boolean): AppMode {
	if (parsed.mode === "rpc") {
		return "rpc";
	}
	if (parsed.mode === "json") {
		return "json";
	}
	if (parsed.print || !stdinIsTTY || !stdoutIsTTY) {
		return "print";
	}
	return "interactive";
}

function toPrintOutputMode(appMode: AppMode): Exclude<Mode, "rpc"> {
	return appMode === "json" ? "json" : "text";
}

function isPlainRuntimeMetadataCommand(parsed: Args): boolean {
	return !parsed.print && parsed.mode === undefined && (parsed.help === true || parsed.listModels !== undefined);
}

async function runAuthLoginCommand(args: string[]): Promise<number> {
	const cwd = process.cwd();
	const agentDir = getAgentDir();
	const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
	applyHttpProxySettings(settingsManager.getGlobalSettings().httpProxy);
	configureHttpDispatcher(settingsManager.getHttpIdleTimeoutMs());
	const modelRuntime = await ModelRuntime.create({ allowModelNetwork: false, signal: AbortSignal.timeout(15_000) });

	const controller = new AbortController();
	const interrupt = () => controller.abort();
	process.on("SIGINT", interrupt);
	try {
		return await runAuthLogin(args, {
			modelRuntime,
			terminal: createProcessLoginTerminal(interrupt),
			agentDir,
			cwd,
			getDeviceId: () => settingsManager.getOrCreateDeviceId(),
			signal: controller.signal,
		});
	} finally {
		process.off("SIGINT", interrupt);
	}
}

async function runAuthLogoutCommand(args: string[]): Promise<number> {
	const signal = AbortSignal.timeout(15_000);
	const modelRuntime = await ModelRuntime.create({ allowModelNetwork: false, signal });
	return runAuthLogout(args, {
		modelRuntime,
		terminal: { write: (line) => console.log(line), error: (line) => console.error(line) },
		signal,
	});
}

async function runAuthCommand(args: string[]): Promise<boolean> {
	if (isAuthCommandHelp(args)) {
		printAuthCommandHelp();
		return true;
	}
	if (args[0] === "auth" && args[1] === "login") {
		// main() already applied --offline.
		process.exitCode = await runAuthLoginCommand(args.slice(2).filter((arg) => arg !== "--offline"));
		return true;
	}
	if (args[0] === "auth" && args[1] === "logout") {
		process.exitCode = await runAuthLogoutCommand(args.slice(2).filter((arg) => arg !== "--offline"));
		return true;
	}

	let command: AuthCommand | undefined;
	try {
		command = parseAuthCommand(args);
	} catch (error) {
		const message = error instanceof AuthCommandError ? error.message : "Failed to parse auth command";
		console.error(chalk.red(`Error: ${message}`));
		process.exitCode = 1;
		return true;
	}
	if (!command) return false;

	const parsed = parseArgs(command.args);
	if (parsed.unknownFlags.size > 0) {
		const option = parsed.unknownFlags.keys().next().value;
		console.error(chalk.red(`Unknown option --${option} for "${getAuthCommandName(command.kind)}".`));
		console.error(chalk.dim(`Use "${APP_NAME} --help" or "${getAuthCommandUsage(command.kind)}".`));
		process.exitCode = 1;
		return true;
	}
	try {
		if (parsed.diagnostics.length > 0) {
			throw new AuthCommandError(parsed.diagnostics.map((diagnostic) => diagnostic.message).join("\n"));
		}
		if (command.kind !== "check") {
			const signal = AbortSignal.timeout(15_000);
			const modelRuntime = await ModelRuntime.create({ allowModelNetwork: false, signal });
			const credential = await resolveCredentialForPrint(
				parsed,
				modelRuntime,
				command.kind,
				command.minExpiryMs,
				signal,
			);
			process.stdout.write(`${credential}\n`);
			return true;
		}

		const requestedAuth = validateAuthCommandArgs(parsed, command.kind);
		let result: AuthCheckResult;
		let credential: string | undefined;
		try {
			const credentials = command.noRefresh ? new ReadOnlyAuthStorage() : AuthStorage.create();
			const modelRuntime = await createAuthCheckModelRuntime(credentials);
			result = await checkProviderAuth(parsed, modelRuntime, { refresh: !command.noRefresh });
			if (command.credentials && result.status === "ready") {
				credential = await getProviderCredential(result.provider, modelRuntime, credentials, {
					refresh: !command.noRefresh,
				});
				if (!credential) {
					result = { status: "not_ready", provider: result.provider, reason: "credential_not_available" };
				}
			}
		} catch {
			result = {
				status: "invalid",
				provider: requestedAuth.provider ?? requestedAuth.model!,
				reason: "invalid_state",
			};
		}
		const output = command.json
			? JSON.stringify({ ...result, ...(credential ? { credentials: credential } : {}) })
			: (credential ?? result.status);
		process.stdout.write(`${output}\n`);
		process.exitCode = result.status === "ready" ? 0 : result.status === "not_ready" ? 1 : 2;
	} catch (error) {
		const message = error instanceof AuthCommandError ? error.message : "Failed to resolve credential";
		console.error(chalk.red(`Error: ${message}`));
		process.exitCode = command.kind === "check" ? 2 : 1;
	}
	return true;
}

async function prepareInitialMessage(
	parsed: Args,
	stdinContent?: string,
): Promise<{
	initialMessage?: string;
	initialImages?: ImageContent[];
}> {
	if (parsed.fileArgs.length === 0) {
		return buildInitialMessage({ parsed, stdinContent });
	}

	// AgentSession resizes these after extension hooks select the request model.
	const { text, images } = await processFileArguments(parsed.fileArgs, { autoResizeImages: false });
	return buildInitialMessage({
		parsed,
		fileText: text,
		fileImages: images,
		stdinContent,
	});
}

/** Result from resolving a session argument */
type ResolvedSession =
	| { type: "path"; path: string } // Direct file path
	| { type: "local"; path: string } // Found in current project
	| { type: "global"; path: string; cwd: string } // Found in different project
	| { type: "not_found"; arg: string }; // Not found anywhere

/**
 * Resolve a session argument to a file path.
 * If it looks like a path, use as-is. Otherwise try to match as session ID prefix.
 */
function findLocalSessionByExactId(
	sessionId: string,
	cwd: string,
	sessionDir?: string,
): { type: "local"; path: string } | undefined {
	const path = SessionManager.findById(cwd, sessionId, sessionDir);
	return path ? { type: "local", path } : undefined;
}

async function resolveSessionPath(sessionArg: string, cwd: string, sessionDir?: string): Promise<ResolvedSession> {
	// If it looks like a file path, resolve it before handing it to the session manager.
	if (sessionArg.includes("/") || sessionArg.includes("\\") || sessionArg.endsWith(".jsonl")) {
		return { type: "path", path: resolvePath(sessionArg, cwd) };
	}

	// Exact IDs only require reading session headers. Prefix lookups fully read
	// only matching sessions, whose activity times order ambiguous matches.
	const exactLocalMatch = findLocalSessionByExactId(sessionArg, cwd, sessionDir);
	if (exactLocalMatch) {
		return exactLocalMatch;
	}

	const [localMatch] = await listProjectSessionSummaries(cwd, sessionDir, { idPrefix: sessionArg });
	if (localMatch) {
		return { type: "local", path: localMatch.path };
	}

	// Try global search across all projects
	const globalMatches = await listAllSessionSummaries(sessionDir, { idPrefix: sessionArg });
	const globalMatch = globalMatches.find((s) => s.id === sessionArg) ?? globalMatches[0];

	if (globalMatch) {
		return { type: "global", path: globalMatch.path, cwd: globalMatch.cwd };
	}

	// Not found anywhere
	return { type: "not_found", arg: sessionArg };
}

/** Prompt user for yes/no confirmation */
async function promptConfirm(message: string): Promise<boolean> {
	return new Promise((resolve) => {
		const rl = createInterface({
			input: process.stdin,
			output: process.stdout,
		});
		rl.question(`${message} [y/N] `, (answer) => {
			rl.close();
			resolve(answer.toLowerCase() === "y" || answer.toLowerCase() === "yes");
		});
	});
}

function validateForkFlags(parsed: Args): void {
	if (!parsed.fork) return;

	const conflictingFlags = [
		parsed.session ? "--session" : undefined,
		parsed.continue ? "--continue" : undefined,
		parsed.resume ? "--resume" : undefined,
		parsed.noSession ? "--no-session" : undefined,
	].filter((flag): flag is string => flag !== undefined);

	if (conflictingFlags.length > 0) {
		console.error(chalk.red(`Error: --fork cannot be combined with ${conflictingFlags.join(", ")}`));
		process.exit(1);
	}
}

function validateSessionIdFlags(parsed: Args): void {
	if (parsed.sessionId === undefined) return;

	const conflictingFlags = [
		parsed.session ? "--session" : undefined,
		parsed.continue ? "--continue" : undefined,
		parsed.resume ? "--resume" : undefined,
	].filter((flag): flag is string => flag !== undefined);

	if (conflictingFlags.length > 0) {
		console.error(chalk.red(`Error: --session-id cannot be combined with ${conflictingFlags.join(", ")}`));
		process.exit(1);
	}

	try {
		assertValidSessionId(parsed.sessionId);
	} catch (error: unknown) {
		const message = error instanceof Error ? error.message : String(error);
		console.error(chalk.red(`Error: ${message}`));
		process.exit(1);
	}
}

function openSessionOrExit(path: string, sessionDir?: string): SessionManager {
	try {
		return SessionManager.open(path, sessionDir);
	} catch (error: unknown) {
		const message = error instanceof Error ? error.message : String(error);
		console.error(chalk.red(`Error: ${message}`));
		process.exit(1);
	}
}

function forkSessionOrExit(sourcePath: string, cwd: string, sessionDir?: string, sessionId?: string): SessionManager {
	try {
		return SessionManager.forkFrom(sourcePath, cwd, sessionDir, { id: sessionId });
	} catch (error: unknown) {
		const message = error instanceof Error ? error.message : String(error);
		console.error(chalk.red(`Error: ${message}`));
		process.exit(1);
	}
}

export async function createSessionManager(
	parsed: Args,
	cwd: string,
	sessionDir: string | undefined,
	settingsManager: SettingsManager,
): Promise<SessionManager> {
	if (parsed.noSession || parsed.help || parsed.listModels !== undefined) {
		return SessionManager.inMemory(cwd, parsed.sessionId !== undefined ? { id: parsed.sessionId } : undefined);
	}

	if (parsed.fork) {
		if (parsed.sessionId) {
			const existingTarget = findLocalSessionByExactId(parsed.sessionId, cwd, sessionDir);
			if (existingTarget) {
				console.error(chalk.red(`Session already exists with id '${parsed.sessionId}'`));
				process.exit(1);
			}
		}

		const resolved = await resolveSessionPath(parsed.fork, cwd, sessionDir);

		switch (resolved.type) {
			case "path":
			case "local":
			case "global":
				return forkSessionOrExit(resolved.path, cwd, sessionDir, parsed.sessionId);

			case "not_found":
				console.error(chalk.red(`No session found matching '${resolved.arg}'`));
				process.exit(1);
		}
	}

	if (parsed.session) {
		const resolved = await resolveSessionPath(parsed.session, cwd, sessionDir);

		switch (resolved.type) {
			case "path":
			case "local":
				return openSessionOrExit(resolved.path, sessionDir);

			case "global": {
				console.log(chalk.yellow(`Session found in different project: ${resolved.cwd}`));
				const shouldFork = await promptConfirm("Fork this session into current directory?");
				if (!shouldFork) {
					console.log(chalk.dim("Aborted."));
					process.exit(0);
				}
				return forkSessionOrExit(resolved.path, cwd, sessionDir);
			}

			case "not_found":
				console.error(chalk.red(`No session found matching '${resolved.arg}'`));
				process.exit(1);
		}
	}

	if (parsed.resume) {
		try {
			const selectedPath = await selectSession(
				(onProgress, signal) => SessionManager.listSummaries(cwd, sessionDir, onProgress, signal),
				(onProgress, signal) => SessionManager.listAllSummaries(sessionDir, onProgress, signal),
				settingsManager,
				{
					currentFullTextLoader: (onProgress, signal) => SessionManager.list(cwd, sessionDir, onProgress, signal),
					allFullTextLoader: (onProgress, signal) => SessionManager.listAll(sessionDir, onProgress, signal),
				},
			);
			if (!selectedPath) {
				console.log(chalk.dim("No session selected"));
				process.exit(0);
			}
			return SessionManager.open(selectedPath, sessionDir);
		} finally {
			stopThemeWatcher();
		}
	}

	if (parsed.continue) {
		return SessionManager.continueRecent(cwd, sessionDir);
	}

	if (parsed.sessionId) {
		const existingSession = findLocalSessionByExactId(parsed.sessionId, cwd, sessionDir);
		if (existingSession) {
			return SessionManager.open(existingSession.path, sessionDir);
		}
		console.error(
			chalk.yellow(
				`Warning: No project session found with id '${parsed.sessionId}'; creating a new session with that id.`,
			),
		);
	}

	return SessionManager.create(cwd, sessionDir, { id: parsed.sessionId });
}

function buildSessionOptions(
	parsed: Args,
	scopedModels: ScopedModel[],
	hasExistingSession: boolean,
	modelRuntime: ModelRuntime,
	settingsManager: SettingsManager,
): {
	options: CreateAgentSessionOptions;
	cliThinkingFromModel: boolean;
	diagnostics: AgentSessionRuntimeDiagnostic[];
} {
	const options: CreateAgentSessionOptions = {};
	const diagnostics: AgentSessionRuntimeDiagnostic[] = [];
	let cliThinkingFromModel = false;

	// Model from CLI
	// - supports --provider <name> --model <pattern>
	// - supports --model <provider>/<pattern>
	if (parsed.provider && !parsed.model) {
		diagnostics.push({
			type: "error",
			message: `--provider requires --model (for example: --provider ${parsed.provider} --model <pattern>)`,
		});
	}
	if (parsed.model) {
		const resolved = resolveCliModel({
			cliProvider: parsed.provider,
			cliModel: parsed.model,
			cliThinking: parsed.thinking,
			inlineApiKey: Boolean(parsed.apiKey),
			modelRuntime,
		});
		if (resolved.warning) {
			diagnostics.push({ type: "warning", message: resolved.warning });
		}
		if (resolved.error) {
			diagnostics.push({ type: "error", message: resolved.error });
		}
		if (resolved.model) {
			options.model = resolved.model;
			// Allow "--model <pattern>:<thinking>" as a shorthand.
			// Explicit --thinking still takes precedence (applied later).
			if (!parsed.thinking && resolved.thinkingLevel) {
				options.thinkingLevel = resolved.thinkingLevel;
				cliThinkingFromModel = true;
			}
		}
	}

	if (!options.model && scopedModels.length > 0 && !hasExistingSession) {
		const enabledModels = parsed.models ? undefined : settingsManager.getEnabledModels();
		const { scopedModel, warning } = selectScopedInitialModel({
			scopedModels,
			defaultProvider: settingsManager.getDefaultProvider(),
			defaultModelId: settingsManager.getDefaultModel(),
			savedScope: enabledModels && { source: "enabledModels", patterns: enabledModels },
			modelRuntime,
		});
		if (warning) diagnostics.push({ type: "warning", message: warning });
		options.model = scopedModel.model;
		// Use thinking level from scoped model config if explicitly set
		if (!parsed.thinking && scopedModel.thinkingLevel) {
			options.thinkingLevel = scopedModel.thinkingLevel;
		}
	}

	// Thinking level from CLI (takes precedence over scoped model thinking levels set above)
	if (parsed.thinking) {
		options.thinkingLevel = parsed.thinking;
	}

	// Scoped models for Ctrl+P cycling
	// Keep thinking level undefined when not explicitly set in the model pattern.
	// Undefined means "inherit current session thinking level" during cycling.
	if (scopedModels.length > 0) {
		options.scopedModels = scopedModels.map((sm) => ({
			model: sm.model,
			thinkingLevel: sm.thinkingLevel,
		}));
	}

	// API key from CLI - set as a non-persistent runtime override
	// (handled by caller before createAgentSession)

	// Tools
	if (parsed.noTools) {
		options.noTools = "all";
	} else if (parsed.noBuiltinTools) {
		options.noTools = "builtin";
	}
	if (parsed.tools) {
		options.tools = [...parsed.tools];
	}
	if (parsed.excludeTools) {
		options.excludeTools = [...parsed.excludeTools];
	}

	return { options, cliThinkingFromModel, diagnostics };
}

function resolveCliPaths(cwd: string, paths: string[] | undefined): string[] | undefined {
	return paths?.map((value) => (isLocalPath(value) ? resolvePath(value, cwd) : value));
}

export interface MainOptions {
	extensionFactories?: InlineExtension[];
}

export async function main(cliArgs: string[], options?: MainOptions) {
	const workingSessionTransport = consumeWorkingSessionEnvironment();
	resetTimings();
	// First, before anything reads the agent dir, and before subcommands are recognized so the flag works with them.
	// Modules have already loaded at this point: a value they cached from getAgentDir() at load ignores the flag.
	const agentDirArg = applyAgentDirArg(cliArgs);
	if (agentDirArg.kind === "error") {
		console.error(chalk.red(`Error: ${agentDirArg.message}`));
		process.exit(1);
	}
	const args = agentDirArg.args;
	// Taken in every mode, before anything starts a child process: pi reports its own resume command, and
	// shells, editors and extension processes it starts must not replace it or register commands that later
	// run with the user's rights (OSC 7577).
	const programResumeToken = takeProgramResumeToken();
	// Validate the cut and journal before migrations, setup, resources or model selection.
	const parsed = parseArgs(args);
	const restartStartup = parsed.workingSession && process.env[RESTART_HANDOFF_ENV] ? reportRestartStartup : undefined;
	restartStartup?.("reading the saved session");
	let saved = resolveWorkingSession(parsed.workingSession ? resolvePath(parsed.workingSession) : undefined);
	if (saved && !saved.launch)
		throw new Error(
			"CLI native restore requires a launch descriptor; use the SDK for an explicit host-bound restore",
		);
	if (saved?.mode && !["tui", "rpc", "print", "json"].includes(saved.mode.kind))
		throw new Error(`Unsupported native working-session mode: ${saved.mode.kind}`);
	if (
		saved &&
		(parsed.session ||
			parsed.sessionId ||
			parsed.continue ||
			parsed.resume ||
			parsed.fork ||
			parsed.noSession ||
			parsed.name)
	)
		throw new Error("--working-session cannot be combined with journal selection or --name");
	// The CLI owns this admitted tree; no callback or await precedes materialization.
	if (saved?.launch) {
		if (agentDirArg.agentDir) {
			saved.launch.agentDir = getAgentDir();
		} else if (!process.env[ENV_AGENT_DIR]) {
			process.env[ENV_AGENT_DIR] = resolvePath(saved.launch.agentDir);
		}
	}
	let savedManager = saved && openAdmittedWorkingSession(saved, getAgentDir());
	const handoff =
		saved && process.env[RESTART_HANDOFF_ENV] ? parseRestartHandoff(process.env[RESTART_HANDOFF_ENV]!) : undefined;
	restartStartup?.("loading settings and extensions");
	if (saved?.launch) {
		const launch = saved.launch;
		if (handoff?.extensions) launch.extensions = handoff.extensions;
		parsed.extensions = launch.extensions;
		parsed.skills = launch.skills;
		parsed.promptTemplates = launch.prompts;
		parsed.themes = launch.themes;
		parsed.noExtensions = launch.noExtensions;
		parsed.noSkills = launch.noSkills;
		parsed.noPromptTemplates = launch.noPromptTemplates;
		parsed.noThemes = launch.noThemes;
		parsed.noContextFiles = launch.noContextFiles;
		parsed.systemPrompt = launch.systemPrompt;
		parsed.appendSystemPrompt = launch.appendSystemPrompt;
		parsed.projectTrustOverride = launch.trustProject;
		parsed.unknownFlags = new Map(saved.flags);
		// Only initial restore consumes the saved loadout. Rebuild the launch policy for /new,
		// /resume and /fork, including modifiers applied to an empty (--no-tools) base.
		parsed.tools = saved.defaultToolModifiers.length ? saved.defaultToolModifiers : saved.allowedTools;
		parsed.excludeTools = saved.excludedTools;
		parsed.noTools = saved.allowedTools !== undefined;
		parsed.noBuiltinTools = !saved.usesDefaultTools && !parsed.noTools;
	}
	// Commands and startup selectors can load user-authored themes before runtime creation.
	setThemeJsonValidator(validateThemeJson);
	const extensionFactories = [...builtInExtensions, ...(options?.extensionFactories ?? [])];
	const offlineMode = saved?.launch?.offline ?? (parsed.offline || isOfflineModeEnabled());
	if (saved?.launch?.offline === false) delete process.env.PI_OFFLINE;
	if (offlineMode) {
		process.env.PI_OFFLINE = "1";
		process.env.PI_SKIP_VERSION_CHECK = "1";
	}

	if (await runAuthCommand(args)) {
		return;
	}

	if (process.platform === "win32") {
		cleanupWindowsSelfUpdateQuarantine(getPackageDir());
	}
	cleanupManagedInstall();

	let cwd: string;
	try {
		cwd = saved?.cwd ?? process.cwd();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		console.error(
			chalk.red(
				"Error: The current working directory no longer exists. Change to an existing directory and try again.",
			),
		);
		process.exit(1);
	}
	const agentDir = saved?.launch?.agentDir ?? getAgentDir();
	const trustStore = new ProjectTrustStore(agentDir);
	const savedProjectTrusted = saved
		? (saved.launch?.trustProject ?? (hasTrustRequiringProjectResources(cwd) ? false : (trustStore.get(cwd) ?? true)))
		: undefined;
	const bootstrapSettingsManager = SettingsManager.create(cwd, agentDir, {
		projectTrusted: saved && handoff ? savedProjectTrusted : false,
	});
	if (saved && handoff) {
		const refreshed = bootstrapSettingsManager.refreshWorkingSessionSettings(saved.settingsLayers);
		saved.settings = refreshed.settings;
		saved.settingsLayers = refreshed.settingsLayers;
	}
	if (saved) bootstrapSettingsManager.restoreWorkingSession(saved.settings, saved.settingsLayers);
	applyHttpProxySettings(bootstrapSettingsManager.getGlobalSettings().httpProxy);
	configureHttpDispatcher(saved ? bootstrapSettingsManager.getHttpIdleTimeoutMs() : undefined);

	if (await handlePackageCommand(args, { extensionFactories })) {
		const exitCode = process.exitCode ?? 0;
		if (process.platform === "win32" && exitCode === 0 && args[0] === "update") {
			// We normally prefer process.exit(0) for package commands so bad extensions cannot keep
			// one-shot commands alive. On Windows, Node can assert after fetch() if process.exit(0)
			// runs during teardown; let successful `pi update` drain naturally instead.
			// https://github.com/nodejs/node/issues/56645
			return;
		}
		process.exit(exitCode);
		return;
	}

	if (await handleConfigCommand(args, { extensionFactories })) {
		return;
	}

	if (args[0] === "mcp") {
		const { runMcpCommand } = await loadMcpCommand();
		process.exitCode = await runMcpCommand(args.slice(1), { cwd, agentDir });
		return;
	}

	if (parsed.diagnostics.length > 0) {
		for (const d of parsed.diagnostics) {
			const color = d.type === "error" ? chalk.red : chalk.yellow;
			console.error(color(`${d.type === "error" ? "Error" : "Warning"}: ${d.message}`));
		}
		if (parsed.diagnostics.some((d) => d.type === "error")) {
			process.exit(1);
		}
	}
	time("parseArgs");

	if (parsed.version) {
		console.log(VERSION);
		process.exit(0);
	}

	if (parsed.buildInfo) {
		console.log(JSON.stringify(getBuildInfo(), null, 2));
		process.exit(0);
	}

	if (parsed.export) {
		let result: string;
		try {
			const outputPath = parsed.messages.length > 0 ? parsed.messages[0] : undefined;
			const maxSizeBytes = parsed.maxSize !== undefined ? parseByteSize(parsed.maxSize) : undefined;
			result = await exportFromFile(parsed.export, {
				outputPath,
				maxSizeBytes,
				sessionDir: parsed.sessionDir ?? process.env[ENV_SESSION_DIR],
			});
		} catch (error: unknown) {
			const message = error instanceof Error ? error.message : "Failed to export session";
			console.error(chalk.red(`Error: ${message}`));
			process.exit(1);
		}
		console.log(`Exported to: ${result}`);
		process.exit(0);
	}

	let appMode = resolveAppMode(parsed, process.stdin.isTTY, process.stdout.isTTY);
	if (saved?.mode) {
		const mode = saved.mode.kind;
		appMode = mode === "tui" ? "interactive" : (mode as AppMode);
	}
	const managedRestart =
		appMode === "interactive" &&
		!parsed.help &&
		parsed.listModels === undefined &&
		!isEnvFlagEnabled(process.env.PI_STARTUP_BENCHMARK)
			? createManagedRestart()
			: undefined;
	if (managedRestart) {
		// Lifecycle control is always present in managed sessions, even with -ne.
		extensionFactories.push({ name: "restart", factory: restartExtension, hidden: true });
	}
	const shouldTakeOverStdout = appMode !== "interactive" && !isPlainRuntimeMetadataCommand(parsed);
	if (shouldTakeOverStdout) {
		takeOverStdout();
	}

	if (parsed.mode === "rpc" && parsed.fileArgs.length > 0) {
		console.error(chalk.red("Error: @file arguments are not supported in RPC mode"));
		process.exit(1);
	}

	validateForkFlags(parsed);
	validateSessionIdFlags(parsed);

	// Run migrations (pass cwd for project-local migrations)
	const { migratedAuthProviders: migratedProviders, deprecationWarnings } = saved
		? { migratedAuthProviders: [], deprecationWarnings: [] }
		: runMigrations(cwd);
	time("runMigrations");

	const startupSettingsManager = SettingsManager.create(
		cwd,
		agentDir,
		saved ? { projectTrusted: savedProjectTrusted } : undefined,
	);
	if (saved) startupSettingsManager.restoreWorkingSession(saved.settings, saved.settingsLayers);
	const startupSettingsDiagnostics = collectSettingsDiagnostics(startupSettingsManager);

	// Experimental first-time setup: analytics opt-in.
	// Runs before any runtime services are created so the chosen settings apply everywhere.
	if (
		!saved &&
		appMode === "interactive" &&
		!parsed.help &&
		parsed.listModels === undefined &&
		shouldRunFirstTimeSetup()
	) {
		await showFirstTimeSetup(startupSettingsManager);
		time("firstTimeSetup");
	}

	if (appMode === "interactive" && parsed.useTheme !== undefined) {
		startupSettingsManager.applyOverrides({ theme: parsed.useTheme });
	}

	// Decide the final runtime cwd before creating cwd-bound runtime services.
	// --session and --resume may select a session from another project, so project-local
	// settings, resources, provider registrations, and models must be resolved only after
	// the target session cwd is known. The startup-cwd settings manager is used only for
	// sessionDir lookup during session selection.
	const envSessionDir = process.env[ENV_SESSION_DIR];
	const sessionDir =
		(parsed.sessionDir ? normalizePath(parsed.sessionDir) : undefined) ??
		(envSessionDir ? expandTildePath(envSessionDir) : undefined) ??
		startupSettingsManager.getSessionDir();
	let sessionManager: SessionManager | undefined =
		savedManager ?? (await createSessionManager(parsed, cwd, sessionDir, startupSettingsManager));
	savedManager = undefined;
	const missingSessionCwdIssue = getMissingSessionCwdIssue(sessionManager, cwd);
	if (missingSessionCwdIssue) {
		if (appMode === "interactive") {
			const sessionFile = missingSessionCwdIssue.sessionFile!;
			const choice = await showStartupSelector(
				startupSettingsManager,
				formatMissingSessionCwdPrompt(missingSessionCwdIssue),
				getMissingSessionCwdOptions(missingSessionCwdIssue),
			);
			switch (choice) {
				case "continue":
					sessionManager = SessionManager.open(sessionFile, sessionDir, cwd);
					break;
				// Fork like `--session <id>` from another project, so the choice sticks without rewriting history (#11060).
				case "fork":
					sessionManager = forkSessionOrExit(sessionFile, cwd, sessionDir);
					break;
				case undefined:
					process.exit(0);
			}
		} else {
			console.error(chalk.red(new MissingSessionCwdError(missingSessionCwdIssue).message));
			process.exit(1);
		}
	}
	if (parsed.name !== undefined) {
		const name = normalizeSessionName(parsed.name);
		if (name === undefined) {
			console.error(chalk.red("Error: --name requires a non-empty value"));
			process.exit(1);
		}
		sessionManager.appendSessionInfo(name);
	}
	time("createSessionManager");

	const sessionCwd = sessionManager.getCwd();
	const autoTrustOnReloadCwd =
		parsed.projectTrustOverride === undefined && !hasTrustRequiringProjectResources(sessionCwd)
			? sessionCwd
			: undefined;
	const trustPromptMode: AppMode = parsed.help || parsed.listModels !== undefined ? "print" : appMode;
	const projectTrustByCwd = new Map<string, boolean>();

	const resolvedExtensionPaths = resolveCliPaths(cwd, parsed.extensions);
	const resolvedSkillPaths = resolveCliPaths(cwd, parsed.skills);
	const resolvedPromptTemplatePaths = resolveCliPaths(cwd, parsed.promptTemplates);
	const resolvedThemePaths = resolveCliPaths(cwd, parsed.themes);
	// Interactive mode installs and refreshes packages again on /reload, /new, /resume and /fork while the TUI
	// draws on the terminal, where git and npm output would corrupt its screen (#11264). Their output is
	// captured, and until the TUI starts each install is announced on stderr instead.
	const packageCommandOutput = appMode === "interactive" ? "capture" : "inherit";
	let announcePackageInstalls = packageCommandOutput === "capture";
	const onPackageProgress = (event: ProgressEvent) => {
		if (announcePackageInstalls && event.type === "start" && event.message) {
			console.error(chalk.dim(event.message));
		}
	};
	const launchedFromRestore = saved !== undefined;
	const disabledBuiltinExtensions = saved?.launch
		? saved.launch.disabledBuiltinExtensions
		: parsed.noMcp
			? ["mcp"]
			: undefined;
	const startupCwd = cwd;
	const startupAgentDir = agentDir;
	const startupHasThemeOverride = appMode === "interactive" && parsed.useTheme !== undefined;
	let startupSettingsReused = false;
	const createRuntime: CreateAgentSessionRuntimeFactory = async ({
		cwd,
		agentDir,
		sessionManager,
		sessionStartEvent,
		projectTrustContext,
	}) => {
		const isInitialRuntime = sessionStartEvent === undefined;
		const projectTrustDiagnostics: AgentSessionRuntimeDiagnostic[] = [];
		const cachedProjectTrust = projectTrustByCwd.get(cwd);
		const hasTrustRequiringResources = hasTrustRequiringProjectResources(cwd);
		const shouldResolveProjectTrust =
			parsed.projectTrustOverride === undefined && cachedProjectTrust === undefined && hasTrustRequiringResources;
		const projectTrusted = shouldResolveProjectTrust
			? false
			: (cachedProjectTrust ?? parsed.projectTrustOverride ?? trustStore.get(cwd) ?? !hasTrustRequiringResources);
		const workingSessionPolicy =
			isInitialRuntime && saved
				? {
						cwd: saved.cwd,
						launch: saved.launch,
						settings: saved.settings,
						settingsLayers: saved.settingsLayers,
						flags: saved.flags,
					}
				: undefined;
		const reuseStartupSettings =
			isInitialRuntime &&
			!startupSettingsReused &&
			!startupHasThemeOverride &&
			pathsEqual(cwd, startupCwd) &&
			pathsEqual(agentDir, startupAgentDir) &&
			projectTrusted === startupSettingsManager.isProjectTrusted();
		let runtimeSettingsManager: SettingsManager;
		if (reuseStartupSettings) {
			startupSettingsReused = true;
			runtimeSettingsManager = startupSettingsManager;
		} else {
			runtimeSettingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted });
			if (workingSessionPolicy)
				runtimeSettingsManager.restoreWorkingSession(
					workingSessionPolicy.settings,
					workingSessionPolicy.settingsLayers,
				);
		}
		const hasExistingSession = sessionManager.buildSessionContext().messages.length > 0;
		// A provider prefix is a scheduling hint only. The normal resolver still owns selection.
		let startupProvider: string | undefined;
		if (isInitialRuntime && !saved && !hasExistingSession && !parsed.help && parsed.listModels === undefined) {
			if (!parsed.model) startupProvider = runtimeSettingsManager.getDefaultProvider();
			else if (parsed.provider) startupProvider = parsed.provider;
			else if (!parsed.apiKey) startupProvider = parsed.model.match(/^([^/]+)\//)?.[1];
		}
		const services = await createAgentSessionServices({
			cwd,
			agentDir,
			settingsManager: runtimeSettingsManager,
			startupProvider,
			modelRuntimeSignal: AbortSignal.timeout(15_000),
			extensionFlagValues: parsed.unknownFlags,
			resourceLoaderReloadOptions: workingSessionPolicy
				? { workingSessionPolicy }
				: shouldResolveProjectTrust
					? {
							resolveProjectTrust: async ({ extensionsResult }) => {
								const trusted = await resolveProjectTrusted({
									cwd,
									trustStore,
									trustOverride: parsed.projectTrustOverride,
									defaultProjectTrust: startupSettingsManager.getDefaultProjectTrust(),
									extensionsResult,
									projectTrustContext:
										projectTrustContext ??
										createProjectTrustContext({
											cwd,
											mode: isInitialRuntime ? trustPromptMode : appMode,
											settingsManager: startupSettingsManager,
											hasUI: isInitialRuntime && trustPromptMode === "interactive",
										}),
									onExtensionError: (message) => projectTrustDiagnostics.push({ type: "warning", message }),
								});
								projectTrustByCwd.set(cwd, trusted);
								return trusted;
							},
						}
					: undefined,
			resourceLoaderOptions: {
				packageCommandOutput,
				onPackageProgress,
				additionalExtensionPaths: resolvedExtensionPaths,
				additionalSkillPaths: resolvedSkillPaths,
				additionalPromptTemplatePaths: resolvedPromptTemplatePaths,
				additionalThemePaths: resolvedThemePaths,
				noExtensions: parsed.noExtensions,
				disabledBuiltinExtensions,
				noSkills: parsed.noSkills,
				noPromptTemplates: parsed.noPromptTemplates,
				noThemes: parsed.noThemes,
				noContextFiles: parsed.noContextFiles,
				systemPrompt: parsed.systemPrompt,
				appendSystemPrompt: parsed.appendSystemPrompt,
				extensionFactories,
				extensionsOverride(result) {
					// /new, /resume and /fork build fresh services from the original arguments.
					result.runtime.onFlagReset = (name) => parsed.unknownFlags.delete(name);
					return result;
				},
			},
		});
		const { settingsManager, modelRuntime, resourceLoader } = services;
		const modelPatterns =
			saved && isInitialRuntime ? undefined : (parsed.models ?? settingsManager.getEnabledModels());
		if (startupProvider) {
			const namedModel = parsed.model
				? parsed.provider
					? parsed.model
					: parsed.model.slice(startupProvider.length + 1)
				: settingsManager.getDefaultModel();
			// Fuzzy matches, scopes and fallback all depend on other providers. Never select from a partial list.
			if (
				modelPatterns?.length ||
				(!parsed.model && settingsManager.getDefaultProvider() !== startupProvider) ||
				!namedModel ||
				!modelRuntime.getModel(startupProvider, namedModel) ||
				!modelRuntime.hasConfiguredAuth(startupProvider)
			) {
				await modelRuntime.waitForStartup();
			}
		}
		const diagnostics: AgentSessionRuntimeDiagnostic[] = [
			...projectTrustDiagnostics,
			...services.diagnostics,
			...collectSettingsDiagnostics(settingsManager),
			...resourceLoader.getExtensions().errors.map(({ path, error }) => ({
				type: "error" as const,
				message: `Failed to load extension "${path}": ${error}`,
			})),
			...(resourceLoader.getExtensions().warnings ?? []).map(({ path, warning }) => ({
				type: "warning" as const,
				message: `Extension package "${path}": ${warning}`,
			})),
		];

		const { scopedModels, diagnostics: modelScopeDiagnostics } =
			modelPatterns && modelPatterns.length > 0
				? await resolveModelScopeWithDiagnostics(modelPatterns, modelRuntime, {
						signal: AbortSignal.timeout(15_000),
					})
				: { scopedModels: [], diagnostics: [] };
		// Returned as diagnostics instead of printed: this factory runs again on /new, /resume and /fork,
		// while the interactive TUI draws on the terminal (#11264).
		diagnostics.push(...modelScopeDiagnostics);
		const {
			options: sessionOptions,
			cliThinkingFromModel,
			diagnostics: sessionOptionDiagnostics,
		} = buildSessionOptions(
			saved && isInitialRuntime ? { ...parsed, model: undefined, provider: undefined, thinking: undefined } : parsed,
			scopedModels,
			hasExistingSession,
			modelRuntime,
			settingsManager,
		);
		diagnostics.push(...sessionOptionDiagnostics);

		if (parsed.apiKey) {
			if (saved?.model && isInitialRuntime)
				sessionOptions.model = modelRuntime.getModel(saved.model.provider, saved.model.id);
			if (!sessionOptions.model) {
				diagnostics.push({
					type: "error",
					message: "--api-key requires a model to be specified via --model, --provider/--model, or --models",
				});
			} else {
				await modelRuntime.setRuntimeApiKey(sessionOptions.model.provider, parsed.apiKey);
			}
		}

		const created = await createSessionFromPreparedServices(
			{
				services,
				sessionManager,
				sessionStartEvent,
				runtimeTrigger: isInitialRuntime && saved && managedRestart && handoff ? "restart" : undefined,
				model: sessionOptions.model,
				thinkingLevel: sessionOptions.thinkingLevel,
				scopedModels: sessionOptions.scopedModels,
				tools: sessionOptions.tools,
				excludeTools: sessionOptions.excludeTools,
				noTools: sessionOptions.noTools,
				customTools: sessionOptions.customTools,
			},
			isInitialRuntime ? saved : undefined,
		);
		diagnostics.push(...created.diagnostics);
		if (isInitialRuntime && !saved && parsed.persistent) {
			try {
				created.session.setPersistent(true);
			} catch (error) {
				diagnostics.push({
					type: "error",
					message: `--persistent: ${error instanceof Error ? error.message : error}`,
				});
			}
		}
		created.session.setWorkingSessionReady(false);
		const cliThinkingOverride = parsed.thinking !== undefined || cliThinkingFromModel;
		if (!launchedFromRestore && created.session.model && cliThinkingOverride) {
			created.session.setThinkingLevel(created.session.thinkingLevel);
		}
		// "Could not restore model x/y. Using a/b." is set again on /resume and /fork. As a diagnostic, every
		// mode reports it at startup and after each replacement. Without any model, the message is login
		// guidance instead: interactive mode shows it at startup, the other modes exit with it below.
		if (created.modelFallbackMessage && created.session.model) {
			diagnostics.push({ type: "warning", message: created.modelFallbackMessage });
		}

		return {
			...created,
			services,
			diagnostics,
		};
	};
	time("createRuntime");
	const runtime = await createAgentSessionRuntime(createRuntime, {
		cwd: sessionManager.getCwd(),
		agentDir,
		sessionManager,
	});
	time("createAgentSessionRuntime");
	saved = undefined;
	sessionManager = undefined;
	managedRestart?.bindSession(() => runtime.session);
	// Extension callbacks have a synchronous ModelRegistry, so finish its snapshot before exposing it.
	if (
		appMode !== "interactive" &&
		runtime.services.resourceLoader
			.getExtensions()
			.extensions.some(
				(extension) =>
					!extension.path.startsWith(BUILTIN_PATH_PREFIX) &&
					(extension.handlers.size > 0 || extension.tools.size > 0 || extension.commands.size > 0),
			)
	) {
		await runtime.services.modelRuntime.waitForStartup();
	}
	setCapabilityOverrides(runtime.services.settingsManager.getTerminalCapabilityOverrides());
	applyHttpProxySettings(runtime.services.settingsManager.getGlobalSettings().httpProxy);
	configureHttpDispatcher(runtime.services.settingsManager.getHttpIdleTimeoutMs());

	// Taking them marks them reported, so the modes do not report them again after a session replacement.
	const startupDiagnostics = deduplicateDiagnostics([
		...startupSettingsDiagnostics,
		...runtime.takeUnreportedDiagnostics(),
	]);
	const hasRuntimeErrors = runtime.diagnostics.some((diagnostic) => diagnostic.type === "error");

	if (parsed.help) {
		writeDiagnosticsToStderr(startupDiagnostics);
		const extensionFlags = runtime.services.resourceLoader
			.getExtensions()
			.extensions.flatMap((extension) => Array.from(extension.flags.values()));
		printHelp(extensionFlags);
		process.exit(0);
	}

	if (parsed.listModels !== undefined) {
		writeDiagnosticsToStderr(startupDiagnostics);
		const searchPattern = typeof parsed.listModels === "string" ? parsed.listModels : undefined;
		await listModels(runtime.services.modelRuntime, searchPattern, AbortSignal.timeout(15_000));
		process.exit(0);
	}

	// Read piped stdin content (if any) - skip for RPC mode which uses stdin for JSON-RPC
	let stdinContent: string | undefined;
	if (appMode !== "rpc") {
		stdinContent = await readPipedStdin();
		if (stdinContent !== undefined && appMode === "interactive") {
			appMode = "print";
		}
	}
	time("readPipedStdin");

	const { initialMessage, initialImages } = await prepareInitialMessage(parsed, stdinContent);
	time("prepareInitialMessage");
	initTheme(runtime.services.settingsManager.getTheme(), appMode === "interactive");
	time("initTheme");

	// Show deprecation warnings in interactive mode
	if (appMode === "interactive" && deprecationWarnings.length > 0) {
		await showDeprecationWarnings(deprecationWarnings);
	}

	time("resolveModelScope");
	if (appMode !== "interactive" || hasRuntimeErrors) {
		writeDiagnosticsToStderr(startupDiagnostics);
	}
	if (hasRuntimeErrors) {
		if (runtime.diagnostics.some((diagnostic) => diagnostic.message.includes("Failed to load extension"))) {
			console.error(chalk.yellow(EXTENSION_LOAD_FAILURE_HINT));
		}
		process.exit(1);
	}
	time("createAgentSession");

	if (appMode !== "interactive" && !runtime.session.model) {
		console.error(chalk.red(formatNoModelsAvailableMessage()));
		process.exit(1);
	}

	const startupBenchmark = isEnvFlagEnabled(process.env.PI_STARTUP_BENCHMARK);
	if (startupBenchmark && appMode !== "interactive") {
		console.error(chalk.red("Error: PI_STARTUP_BENCHMARK only supports interactive mode"));
		process.exit(1);
	}

	await startWorkingSessionControl(
		runtime,
		managedRestart ? (session) => managedRestart.captureFinal(session) : undefined,
		workingSessionTransport,
	);

	// RPC refreshes catalogs here in the background; interactive mode starts its refresh after TUI initialization.
	if (!offlineMode && appMode === "rpc") {
		const signal = AbortSignal.timeout(15_000);
		const rpcModelRuntime = runtime.services.modelRuntime;
		void rpcModelRuntime
			.waitForStartup(undefined, signal)
			.then(() => rpcModelRuntime.refresh({ signal }))
			.catch(() => {});
	}

	if (appMode === "rpc") {
		printTimings();
		await runRpcMode(runtime);
	} else if (appMode === "interactive") {
		announcePackageInstalls = false;
		restartStartup?.("starting the terminal");
		const interactiveMode = new InteractiveMode(runtime, {
			managedRestart,
			restartStartup,
			migratedProviders,
			startupDiagnostics,
			// A fallback to another model is already in startupDiagnostics.
			modelFallbackMessage: runtime.session.model ? undefined : runtime.modelFallbackMessage,
			autoTrustOnReloadCwd,
			initialMessage,
			initialImages,
			initialMessages: parsed.messages,
			verbose: parsed.verbose,
			tuiMode: parsed.tuiMode,
			initialThemeSetting: parsed.useTheme,
			programResumeToken,
			programResumeFlags: parsed.resumeFlags,
		});
		if (startupBenchmark) {
			await interactiveMode.init();
			time("interactiveMode.init");
			// Give the TUI's stdin handler a brief chance to consume terminal query replies
			// (Kitty keyboard protocol, device attributes, cell size) before restoring the terminal.
			await new Promise((resolve) => setTimeout(resolve, 150));
			await interactiveMode.stop();
			await runtime.dispose();
			stopThemeWatcher();
			printTimings();
			if (process.stdout.writableLength > 0) {
				await new Promise<void>((resolve) => process.stdout.once("drain", resolve));
			}
			if (process.stderr.writableLength > 0) {
				await new Promise<void>((resolve) => process.stderr.once("drain", resolve));
			}
			return;
		}

		printTimings();
		await interactiveMode.run();
	} else {
		printTimings();
		const exitCode = await runPrintMode(runtime, {
			mode: toPrintOutputMode(appMode),
			messages: parsed.messages,
			initialMessage,
			initialImages,
		});
		stopThemeWatcher();
		restoreStdout();
		if (exitCode !== 0) {
			process.exitCode = exitCode;
		}
		return;
	}
}
