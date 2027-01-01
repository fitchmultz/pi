/**
 * Shared session preparation for RPC, print, and interactive clients.
 *
 * This file handles CLI argument parsing and translates them into
 * createAgentSession() options. The SDK does the heavy lifting.
 */

import { takeProgramResumeToken } from "@earendil-works/pi-tui/primitives";
import chalk from "chalk";
import {
	APP_NAME,
	ENV_AGENT_DIR,
	ENV_SESSION_DIR,
	getAgentDir,
	getBuildInfo,
	getPackageDir,
	VERSION,
} from "../config.ts";
import { type AgentSessionRuntime, createAgentSessionRuntime } from "../core/agent-session-runtime.ts";
import type { AgentSessionRuntimeDiagnostic } from "../core/agent-session-services.ts";
import { formatNoModelsAvailableMessage } from "../core/auth-guidance.ts";
import { loadHtmlExport } from "../core/export-html.lazy.ts";
import type { InlineExtension } from "../core/extensions/types.ts";
import { applyHttpProxySettings, configureHttpDispatcher } from "../core/http-dispatcher.ts";
import { takeOverStdout } from "../core/output-guard.ts";
import type { AppMode } from "../core/project-trust.ts";
import { parseByteSize } from "../core/session-export.ts";
import {
	collectSettingsDiagnostics,
	deduplicateDiagnostics,
	SettingsPersistenceError,
} from "../core/settings-diagnostics.ts";
import { SettingsManager } from "../core/settings-manager.ts";
import { BUILTIN_PATH_PREFIX } from "../core/source-info.ts";
import { initTheme, setThemeJsonValidator } from "../core/theme/theme.ts";
import { validateThemeJson } from "../core/theme/theme-schema.ts";
import { resetTimings, time } from "../core/timings.ts";
import { hasTrustRequiringProjectResources, ProjectTrustStore } from "../core/trust-manager.ts";
import {
	openAdmittedWorkingSession,
	resolveWorkingSessionAsync,
	type WorkingSession,
	type WorkingSessionLaunch,
} from "../core/working-session.ts";
import { builtInExtensions } from "../extensions/index.ts";
import { loadMcpCommand } from "../extensions/mcp/cli.lazy.ts";
import restartExtension, { createManagedRestart, type ManagedRestart } from "../extensions/restart/index.ts";
import { runMigrations, showDeprecationWarnings } from "../migrations.ts";
import { writeDiagnosticsToStderr } from "../modes/diagnostics-stderr.ts";
import { isEnvFlagEnabled, isOfflineModeEnabled } from "../utils/env-flags.ts";
import { resolvePath } from "../utils/paths.ts";
import { applyAgentDirArg } from "./agent-dir-arg.ts";
import { type Args, parseArgs } from "./args.ts";
import {
	getPackageCommand,
	loadAuthCommand,
	loadManagedInstall,
	loadPackageCommands,
	loadStartupUi,
	loadWindowsUpdate,
} from "./commands.lazy.ts";
import { processFileArguments } from "./file-processor.ts";
import { buildInitialMessage, type InitialMessageResult } from "./initial-message.ts";
import {
	parseRestartHandoff,
	RESTART_HANDOFF_ENV,
	reportRestartStartup,
	reportRestartStartupProgress,
} from "./restart-protocol.ts";
import { createCliRuntimeFactory } from "./runtime-factory.ts";
import { isRuntimeMetadataCommand, selectStartupSession, validateSessionFlags } from "./session-selection.ts";
import { consumeWorkingSessionEnvironment, startWorkingSessionControl } from "./working-session-control.ts";

export { createSessionManager } from "./session-selection.ts";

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
		process.stdin.on("data", (chunk: string) => {
			data += chunk;
		});
		process.stdin.on("end", () => {
			const content = data.trim();
			resolve(content === "" ? undefined : content);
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
	if (parsed.print === true || !stdinIsTTY || !stdoutIsTTY) {
		return "print";
	}
	return "interactive";
}

function isPlainRuntimeMetadataCommand(parsed: Args): boolean {
	return parsed.print !== true && parsed.mode === undefined && isRuntimeMetadataCommand(parsed);
}

async function prepareInitialMessage(
	parsed: Args,
	stdinContent: string | undefined,
	model: AgentSessionRuntime["session"]["model"],
): Promise<InitialMessageResult> {
	if (parsed.fileArgs.length === 0) {
		return buildInitialMessage({ parsed, stdinContent });
	}

	// AgentSession resizes images after extension hooks select the request model.
	const { text, images, attachments } = await processFileArguments(parsed.fileArgs, {
		autoResizeImages: false,
		model,
	});
	return buildInitialMessage({
		parsed,
		fileText: text,
		fileAttachments: attachments ?? images,
		stdinContent,
	});
}

export interface MainOptions {
	extensionFactories?: InlineExtension[];
}

interface PreparedRuntime {
	runtime: AgentSessionRuntime;
	appMode: AppMode;
	startupBenchmark: boolean;
	parsed: Args;
	initialMessage: InitialMessageResult["initialMessage"];
	initialAttachments: InitialMessageResult["initialAttachments"];
	managedRestart: ManagedRestart | undefined;
	restartStartup: typeof reportRestartStartup | undefined;
	restartStartupProgress: typeof reportRestartStartupProgress | undefined;
	migratedProviders: string[];
	startupDiagnostics: AgentSessionRuntimeDiagnostic[];
	autoTrustOnReloadCwd: string | undefined;
	programResumeToken: string | undefined;
}

function restoredAppMode(saved: WorkingSession): AppMode | undefined {
	const mode = saved.mode?.kind;
	switch (mode) {
		case "tui":
			return "interactive";
		case "rpc":
		case "print":
		case "json":
		case undefined:
			return mode;
		default:
			throw new Error(`Unsupported native working-session mode: ${mode}`);
	}
}

function restoreArgs(parsed: Args, saved: WorkingSession, launch: WorkingSessionLaunch): Args {
	// Only initial restore consumes the saved loadout. Rebuild the launch policy for /new,
	// /resume and /fork, including modifiers applied to an empty (--no-tools) base.
	const noTools = saved.allowedTools !== undefined;
	return {
		...parsed,
		extensions: launch.extensions,
		skills: launch.skills,
		promptTemplates: launch.prompts,
		themes: launch.themes,
		noExtensions: launch.noExtensions,
		noSkills: launch.noSkills,
		noPromptTemplates: launch.noPromptTemplates,
		noThemes: launch.noThemes,
		noContextFiles: launch.noContextFiles,
		systemPrompt: launch.systemPrompt,
		appendSystemPrompt: launch.appendSystemPrompt,
		projectTrustOverride: launch.trustProject,
		tools: saved.defaultToolModifiers.length > 0 ? saved.defaultToolModifiers : saved.allowedTools,
		excludeTools: saved.excludedTools,
		noTools,
		noBuiltinTools: !saved.usesDefaultTools && !noTools,
	};
}

async function readStartupSession(
	path: string,
	parsed: Args,
	agentDir: string | undefined,
	onHydrationProgress?: (bytesRead: number) => void,
) {
	const effectiveAgentDir =
		(agentDir !== undefined && agentDir !== "") || (process.env[ENV_AGENT_DIR] ?? "") !== ""
			? getAgentDir()
			: undefined;
	const saved = await resolveWorkingSessionAsync(resolvePath(path), {
		agentDir: effectiveAgentDir,
		deferHistory: true,
		onProgress: onHydrationProgress,
	});
	if (!saved?.launch) {
		throw new Error(
			"CLI native restore requires a launch descriptor; use the SDK for an explicit host-bound restore",
		);
	}
	const restoredMode = restoredAppMode(saved);
	if (
		[
			parsed.session,
			parsed.sessionId,
			parsed.continue,
			parsed.resume,
			parsed.fork,
			parsed.noSession,
			parsed.name,
		].some(Boolean)
	) {
		throw new Error("--working-session cannot be combined with journal selection or --name");
	}
	// The CLI owns this admitted tree; no callback or await precedes materialization.
	const { launch } = saved;
	if (agentDir !== undefined && agentDir !== "") {
		launch.agentDir = getAgentDir();
	} else if ((process.env[ENV_AGENT_DIR] ?? "") === "") {
		process.env[ENV_AGENT_DIR] = resolvePath(launch.agentDir);
	}
	const savedManager = openAdmittedWorkingSession(saved, getAgentDir());
	return { saved, launch, restoredMode, savedManager };
}

async function admitWorkingSession(parsed: Args, agentDir: string | undefined) {
	const path = parsed.workingSession;
	if (path === undefined || path === "") {
		return { parsed };
	}
	const encoded = process.env[RESTART_HANDOFF_ENV];
	const restarting = encoded !== undefined && encoded !== "";
	const restartStartup = restarting ? reportRestartStartup : undefined;
	const restartStartupProgress = restarting ? reportRestartStartupProgress : undefined;
	restartStartup?.("reading the saved session");
	const { saved, launch, restoredMode, savedManager } = await readStartupSession(
		path,
		parsed,
		agentDir,
		restartStartupProgress ? (bytes) => restartStartupProgress("reading the saved session", bytes) : undefined,
	);
	const handoff = restarting ? parseRestartHandoff(encoded) : undefined;
	restartStartup?.("loading settings and extensions");
	if (handoff?.extensions) {
		launch.extensions = handoff.extensions;
	}
	return {
		// The launcher forwards its original argv. Those extension overrides are already represented
		// by the worker's saved flags, including resets, and are not fresh input to the replacement.
		parsed: restoreArgs(handoff ? { ...parsed, unknownFlags: new Map() } : parsed, saved, launch),
		saved,
		savedManager,
		handoff,
		restartStartup,
		restartStartupProgress,
		restoredMode,
	};
}

function configureOfflineMode(parsed: Args, saved: WorkingSession | undefined): boolean {
	const offlineMode = saved?.launch?.offline ?? (parsed.offline === true || isOfflineModeEnabled());
	if (saved?.launch?.offline === false) {
		delete process.env.PI_OFFLINE;
	}
	if (offlineMode) {
		process.env.PI_OFFLINE = "1";
		process.env.PI_SKIP_VERSION_CHECK = "1";
	}
	return offlineMode;
}

async function cleanupInstalls(): Promise<void> {
	if (process.platform === "win32") {
		const { cleanupWindowsSelfUpdateQuarantine } = await loadWindowsUpdate();
		cleanupWindowsSelfUpdateQuarantine(getPackageDir());
	}
	if ((process.env.PI_MANAGED_INSTALL_ROOT?.trim() ?? "") !== "") {
		const { cleanupManagedInstall } = await loadManagedInstall();
		cleanupManagedInstall();
	}
}

function getStartupCwd(saved: WorkingSession | undefined): string {
	try {
		return saved?.cwd ?? process.cwd();
	} catch (error) {
		if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
			throw error;
		}
		console.error(
			chalk.red(
				"Error: The current working directory no longer exists. Change to an existing directory and try again.",
			),
		);
		process.exit(1);
	}
}

function resolveSavedTrust(saved: WorkingSession, cwd: string, trustStore: ProjectTrustStore): boolean {
	if (saved.launch?.trustProject !== undefined) {
		return saved.launch.trustProject;
	}
	return hasTrustRequiringProjectResources(cwd) ? false : (trustStore.get(cwd) ?? true);
}

function bootstrapSettings({ saved, handoff }: Awaited<ReturnType<typeof admitWorkingSession>>) {
	const restarting = handoff !== undefined;
	const cwd = getStartupCwd(saved);
	const agentDir = saved?.launch?.agentDir ?? getAgentDir();
	const trustStore = new ProjectTrustStore(agentDir);
	const savedProjectTrusted = saved ? resolveSavedTrust(saved, cwd, trustStore) : undefined;
	const bootstrapSettingsManager = SettingsManager.create(cwd, agentDir, {
		projectTrusted: restarting ? savedProjectTrusted : false,
	});
	if (saved && restarting) {
		const refreshed = bootstrapSettingsManager.refreshWorkingSessionSettings(saved.settingsLayers);
		saved.settings = refreshed.settings;
		saved.settingsLayers = refreshed.settingsLayers;
	}
	if (saved) {
		bootstrapSettingsManager.restoreWorkingSession(saved.settings, saved.settingsLayers);
	}
	applyHttpProxySettings(bootstrapSettingsManager.getGlobalSettings().httpProxy);
	configureHttpDispatcher(saved ? bootstrapSettingsManager.getHttpIdleTimeoutMs() : undefined);
	return { cwd, agentDir, trustStore, savedProjectTrusted };
}

async function runSubcommand(
	args: string[],
	extensionFactories: InlineExtension[],
	cwd: string,
	agentDir: string,
): Promise<boolean> {
	if (args[0] === "config") {
		const { handleConfigCommand } = await loadPackageCommands();
		await handleConfigCommand(args, { extensionFactories });
		return true;
	}

	if (getPackageCommand(args[0]) !== undefined) {
		const { handlePackageCommand } = await loadPackageCommands();
		await handlePackageCommand(args, { extensionFactories });
		const exitCode = process.exitCode ?? 0;
		// Exit so extensions cannot keep one-shot commands alive. Let a successful Windows update
		// drain naturally because Node can assert during fetch teardown: https://github.com/nodejs/node/issues/56645
		if (process.platform !== "win32" || exitCode !== 0 || args[0] !== "update") {
			process.exit(exitCode);
		}
		return true;
	}
	if (args[0] === "mcp") {
		const { runMcpCommand } = await loadMcpCommand();
		process.exitCode = await runMcpCommand(args.slice(1), { cwd, agentDir });
		return true;
	}
	return false;
}

function checkArgs(parsed: Args): void {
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

	if (parsed.version === true) {
		console.log(VERSION);
		process.exit(0);
	}

	if (parsed.buildInfo === true) {
		console.log(JSON.stringify(getBuildInfo(), null, 2));
		process.exit(0);
	}
}

async function exportSession(parsed: Args, path: string): Promise<never> {
	let result: string;
	try {
		const outputPath = parsed.messages.length > 0 ? parsed.messages[0] : undefined;
		const maxSizeBytes = parsed.maxSize !== undefined ? parseByteSize(parsed.maxSize) : undefined;
		const { exportFromFile } = await loadHtmlExport();
		result = await exportFromFile(path, {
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

function configureMode(
	parsed: Args,
	appMode: AppMode,
	saved: WorkingSession | undefined,
	extensionFactories: InlineExtension[],
): ManagedRestart | undefined {
	const managedRestart =
		appMode === "interactive" &&
		!isRuntimeMetadataCommand(parsed) &&
		!isEnvFlagEnabled(process.env.PI_STARTUP_BENCHMARK)
			? createManagedRestart(saved?.restartMessageSource)
			: undefined;
	if (managedRestart) {
		// Lifecycle control is always present in managed sessions, even with -ne.
		extensionFactories.push({ name: "restart", factory: restartExtension, hidden: true });
	}
	const shouldTakeOverStdout = appMode !== "interactive" && !isPlainRuntimeMetadataCommand(parsed);
	if (shouldTakeOverStdout) {
		takeOverStdout();
	}

	validateSessionFlags(parsed);
	return managedRestart;
}

function prepareStartupSettings(
	cwd: string,
	agentDir: string,
	saved: WorkingSession | undefined,
	savedProjectTrusted: boolean | undefined,
) {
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
	if (saved) {
		startupSettingsManager.restoreWorkingSession(saved.settings, saved.settingsLayers);
	}
	return { startupSettingsManager, migratedProviders, deprecationWarnings };
}

async function setupInteractiveSession(
	parsed: Args,
	startupSettingsManager: SettingsManager,
	restored: boolean,
): Promise<AgentSessionRuntimeDiagnostic | undefined> {
	let setupWarning: AgentSessionRuntimeDiagnostic | undefined;
	// Experimental first-time setup: analytics opt-in.
	// Run before creating runtime services so the chosen settings apply everywhere.
	if (!restored && !isRuntimeMetadataCommand(parsed)) {
		const { shouldRunFirstTimeSetup, showFirstTimeSetup } = await loadStartupUi();
		if (shouldRunFirstTimeSetup()) {
			try {
				await showFirstTimeSetup(startupSettingsManager);
			} catch (error) {
				if (!(error instanceof SettingsPersistenceError)) {
					throw error;
				}
				setupWarning = { type: "warning", message: error.message };
			}
			time("firstTimeSetup");
		}
	}
	if (parsed.useTheme !== undefined) {
		startupSettingsManager.applyOverrides({ theme: parsed.useTheme });
	}
	return setupWarning;
}

async function waitForExtensionModels(appMode: AppMode, runtime: AgentSessionRuntime): Promise<void> {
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
}

async function prepareInput(
	parsed: Args,
	runtime: AgentSessionRuntime,
	selectedMode: AppMode,
	deprecationWarnings: string[],
) {
	let appMode = selectedMode;
	// RPC owns stdin for JSON-RPC.
	let stdinContent: string | undefined;
	if (appMode !== "rpc") {
		stdinContent = await readPipedStdin();
		if (stdinContent !== undefined && appMode === "interactive") {
			appMode = "print";
		}
	}
	time("readPipedStdin");

	const { initialMessage, initialAttachments } = await prepareInitialMessage(
		parsed,
		stdinContent,
		runtime.session.model,
	);
	time("prepareInitialMessage");
	initTheme(runtime.services.settingsManager.getTheme(), appMode === "interactive");
	time("initTheme");

	// Show deprecation warnings in interactive mode
	if (appMode === "interactive" && deprecationWarnings.length > 0) {
		await showDeprecationWarnings(deprecationWarnings);
	}
	return { initialMessage, initialAttachments, appMode };
}

function checkRuntime(
	runtime: AgentSessionRuntime,
	appMode: AppMode,
	startupDiagnostics: AgentSessionRuntimeDiagnostic[],
	hasRuntimeErrors: boolean,
): boolean {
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
		console.error(chalk.red(runtime.modelFallbackMessage ?? formatNoModelsAvailableMessage()));
		process.exit(1);
	}

	const startupBenchmark = isEnvFlagEnabled(process.env.PI_STARTUP_BENCHMARK);
	if (startupBenchmark && appMode !== "interactive") {
		console.error(chalk.red("Error: PI_STARTUP_BENCHMARK only supports interactive mode"));
		process.exit(1);
	}
	return startupBenchmark;
}

function refreshRpcModels(runtime: AgentSessionRuntime): void {
	const signal = AbortSignal.timeout(15_000);
	const rpcModelRuntime = runtime.services.modelRuntime;
	void rpcModelRuntime
		.waitForStartup(undefined, signal)
		.then(() => rpcModelRuntime.refresh({ signal }))
		.then((result) => {
			if (result.aborted) {
				writeDiagnosticsToStderr([
					{
						type: "warning",
						message: signal.aborted
							? "Model catalog refresh timed out after 15s"
							: "Model catalog refresh was aborted",
					},
				]);
				return;
			}
			for (const [provider, error] of result.errors) {
				writeDiagnosticsToStderr([
					{ type: "warning", message: `Model catalog refresh failed for ${provider}: ${error.message}` },
				]);
			}
		})
		.catch((error: unknown) => {
			writeDiagnosticsToStderr([
				{
					type: "warning",
					message: signal.aborted
						? "Model catalog refresh timed out after 15s"
						: `Model catalog refresh failed: ${error instanceof Error ? error.message : String(error)}`,
				},
			]);
		});
}

async function startRuntime(
	parsed: Args,
	runtime: AgentSessionRuntime,
	appMode: AppMode,
	settingsDiagnostics: AgentSessionRuntimeDiagnostic[],
	deprecationWarnings: string[],
) {
	await waitForExtensionModels(appMode, runtime);
	// Taking them marks them reported, so the modes do not report them again after a session replacement.
	const startupDiagnostics = deduplicateDiagnostics([...settingsDiagnostics, ...runtime.takeUnreportedDiagnostics()]);
	const hasRuntimeErrors = runtime.diagnostics.some((diagnostic) => diagnostic.type === "error");
	const input = await prepareInput(parsed, runtime, appMode, deprecationWarnings);
	const startupBenchmark = checkRuntime(runtime, input.appMode, startupDiagnostics, hasRuntimeErrors);
	return { ...input, startupDiagnostics, startupBenchmark };
}

async function parseStartup(cliArgs: string[], options: MainOptions | undefined) {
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
	const admission = await admitWorkingSession(parseArgs(args), agentDirArg.agentDir);
	// Commands and startup selectors can load user-authored themes before runtime creation.
	setThemeJsonValidator(validateThemeJson);
	const extensionFactories = [...builtInExtensions, ...(options?.extensionFactories ?? [])];
	const offlineMode = configureOfflineMode(admission.parsed, admission.saved);
	return { args, admission, programResumeToken, workingSessionTransport, extensionFactories, offlineMode };
}

async function prepareLaunch({ args, admission, extensionFactories }: Awaited<ReturnType<typeof parseStartup>>) {
	const { parsed, saved, restoredMode } = admission;

	if (args[0] === "auth") {
		const { runAuthCommand } = await loadAuthCommand();
		if (await runAuthCommand(args)) {
			return;
		}
	}
	await cleanupInstalls();
	const { cwd, agentDir, trustStore, savedProjectTrusted } = bootstrapSettings(admission);
	if (await runSubcommand(args, extensionFactories, cwd, agentDir)) {
		return;
	}
	checkArgs(parsed);
	if (parsed.export !== undefined && parsed.export !== "") {
		return exportSession(parsed, parsed.export);
	}

	const appMode = restoredMode ?? resolveAppMode(parsed, process.stdin.isTTY, process.stdout.isTTY);
	const managedRestart = configureMode(parsed, appMode, saved, extensionFactories);
	const { startupSettingsManager, migratedProviders, deprecationWarnings } = prepareStartupSettings(
		cwd,
		agentDir,
		saved,
		savedProjectTrusted,
	);
	const setupWarning =
		appMode === "interactive"
			? await setupInteractiveSession(parsed, startupSettingsManager, saved !== undefined)
			: undefined;
	const startupSettingsDiagnostics = collectSettingsDiagnostics(startupSettingsManager);
	if (setupWarning) {
		startupSettingsDiagnostics.push(setupWarning);
	}
	return {
		cwd,
		agentDir,
		trustStore,
		appMode,
		managedRestart,
		startupSettingsManager,
		startupSettingsDiagnostics,
		migratedProviders,
		deprecationWarnings,
	};
}

export async function prepareRuntime(cliArgs: string[], options?: MainOptions): Promise<PreparedRuntime | undefined> {
	const request = await parseStartup(cliArgs, options);
	const launch = await prepareLaunch(request);
	if (!launch) {
		return;
	}
	const { admission, extensionFactories, workingSessionTransport, programResumeToken, offlineMode } = request;
	const { parsed, saved, savedManager, handoff, restartStartup, restartStartupProgress } = admission;
	const {
		cwd,
		agentDir,
		trustStore,
		appMode,
		managedRestart,
		startupSettingsManager,
		startupSettingsDiagnostics,
		migratedProviders,
		deprecationWarnings,
	} = launch;
	const sessionManager = await selectStartupSession(parsed, cwd, appMode, startupSettingsManager, savedManager);
	time("createSessionManager");
	restartStartupProgress?.("loading settings and extensions", 1);

	const sessionCwd = sessionManager.getCwd();
	const autoTrustOnReloadCwd =
		parsed.projectTrustOverride === undefined && !hasTrustRequiringProjectResources(sessionCwd)
			? sessionCwd
			: undefined;
	const startup = {
		cwd,
		agentDir,
		appMode,
		parsed,
		restoredExtensionFlagValues: saved ? new Map(saved.flags) : undefined,
		extensionFactories,
		settings: startupSettingsManager,
		settingsDiagnostics: startupSettingsDiagnostics,
		trustStore,
		restarting: managedRestart !== undefined && handoff !== undefined,
	};
	const { createRuntime, stopAnnouncements } = createCliRuntimeFactory(startup, saved);
	time("createRuntime");
	const runtime = await createAgentSessionRuntime(createRuntime, {
		cwd: sessionManager.getCwd(),
		agentDir,
		sessionManager,
	});
	time("createAgentSessionRuntime");
	restartStartupProgress?.("loading settings and extensions", 2);
	managedRestart?.bindSession(() => runtime.session);
	const input = await startRuntime(parsed, runtime, appMode, startupSettingsDiagnostics, deprecationWarnings);
	restartStartupProgress?.("loading settings and extensions", 3);
	startup.appMode = input.appMode;
	await startWorkingSessionControl(
		runtime,
		managedRestart ? (session) => managedRestart.captureFinal(session) : undefined,
		workingSessionTransport,
	);

	// RPC refreshes catalogs here in the background; interactive mode starts its refresh after TUI initialization.
	if (!offlineMode && input.appMode === "rpc") {
		refreshRpcModels(runtime);
	}

	stopAnnouncements();
	return {
		runtime,
		...input,
		parsed,
		managedRestart,
		restartStartup,
		restartStartupProgress,
		migratedProviders,
		autoTrustOnReloadCwd,
		programResumeToken,
	};
}
