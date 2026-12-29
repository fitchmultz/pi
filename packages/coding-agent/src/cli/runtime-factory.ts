/** Build the initial CLI runtime and rebuild cwd-bound services on session replacement. */
import { setCapabilityOverrides } from "@earendil-works/pi-tui/primitives";
import chalk from "chalk";
import type {
	CreateAgentSessionRuntimeFactory,
	CreateAgentSessionRuntimeResult,
} from "../core/agent-session-runtime.ts";
import {
	type AgentSessionRuntimeDiagnostic,
	type AgentSessionServices,
	type CreateAgentSessionServicesOptions,
	createAgentSessionServices,
	createSessionFromPreparedServices,
} from "../core/agent-session-services.ts";
import type { InlineExtension } from "../core/extensions/types.ts";
import { applyHttpProxySettings, configureHttpDispatcher } from "../core/http-dispatcher.ts";
import {
	resolveCliModel,
	resolveModelScopeWithDiagnostics,
	type ScopedModel,
	selectScopedInitialModel,
} from "../core/model-resolver.ts";
import type { ModelRuntime } from "../core/model-runtime.ts";
import type { ProgressEvent } from "../core/package-resolver.ts";
import { type AppMode, resolveProjectTrusted } from "../core/project-trust.ts";
import type { ResourceLoaderReloadOptions } from "../core/resource-loader.ts";
import type { CreateAgentSessionOptions } from "../core/sdk.ts";
import { collectSettingsDiagnostics, deduplicateDiagnostics } from "../core/settings-diagnostics.ts";
import { SettingsManager } from "../core/settings-manager.ts";
import { hasTrustRequiringProjectResources, type ProjectTrustStore } from "../core/trust-manager.ts";
import type { WorkingSession } from "../core/working-session.ts";
import { writeDiagnosticsToStderr } from "../modes/diagnostics-stderr.ts";
import { isLocalPath, pathsEqual, resolvePath } from "../utils/paths.ts";
import { type Args, printHelp } from "./args.ts";
import { loadModelList } from "./commands.lazy.ts";
import { createProjectTrustContext } from "./project-trust.ts";
import { isRuntimeMetadataCommand } from "./session-selection.ts";

interface RuntimeStartup {
	cwd: string;
	agentDir: string;
	appMode: AppMode;
	parsed: Args;
	restoredExtensionFlagValues: Map<string, boolean | string> | undefined;
	extensionFactories: InlineExtension[];
	settings: SettingsManager;
	settingsDiagnostics: AgentSessionRuntimeDiagnostic[];
	trustStore: ProjectTrustStore;
	restarting: boolean;
}

type RuntimeTarget = Parameters<CreateAgentSessionRuntimeFactory>[0];

function resolveCliPaths(cwd: string, paths: string[] | undefined): string[] | undefined {
	return paths?.map((value) => (isLocalPath(value) ? resolvePath(value, cwd) : value));
}

function createResourceOptions(
	{ cwd, parsed, restoredExtensionFlagValues, appMode, extensionFactories }: RuntimeStartup,
	launch: WorkingSession["launch"],
	onPackageProgress: (event: ProgressEvent) => void,
): CreateAgentSessionServicesOptions["resourceLoaderOptions"] {
	const disabledByFlag = parsed.noMcp === true ? ["mcp"] : undefined;
	return {
		trackLoadedSources: !isRuntimeMetadataCommand(parsed),
		packageCommandOutput: appMode === "interactive" ? "capture" : "inherit",
		onPackageProgress,
		additionalExtensionPaths: resolveCliPaths(cwd, parsed.extensions),
		additionalSkillPaths: resolveCliPaths(cwd, parsed.skills),
		additionalPromptTemplatePaths: resolveCliPaths(cwd, parsed.promptTemplates),
		additionalThemePaths: resolveCliPaths(cwd, parsed.themes),
		noExtensions: parsed.noExtensions,
		disabledBuiltinExtensions: launch ? launch.disabledBuiltinExtensions : disabledByFlag,
		noSkills: parsed.noSkills,
		noPromptTemplates: parsed.noPromptTemplates,
		noThemes: parsed.noThemes,
		noContextFiles: parsed.noContextFiles,
		systemPrompt: parsed.systemPrompt,
		appendSystemPrompt: parsed.appendSystemPrompt,
		extensionFactories,
		extensionsOverride(result) {
			// /new, /resume and /fork build fresh services from the original arguments.
			const { runtime } = result;
			runtime.onFlagReset = (name) => {
				parsed.unknownFlags.delete(name);
				restoredExtensionFlagValues?.delete(name);
			};
			return result;
		},
	};
}

function resolveTrust(
	cwd: string,
	{ parsed, trustStore }: RuntimeStartup,
	projectTrustByCwd: Map<string, boolean>,
): { projectTrusted: boolean; shouldResolveProjectTrust: boolean } {
	const cachedProjectTrust = projectTrustByCwd.get(cwd);
	const hasTrustRequiringResources = hasTrustRequiringProjectResources(cwd);
	const shouldResolveProjectTrust =
		parsed.projectTrustOverride === undefined && cachedProjectTrust === undefined && hasTrustRequiringResources;
	const projectTrusted = shouldResolveProjectTrust
		? false
		: (cachedProjectTrust ?? parsed.projectTrustOverride ?? trustStore.get(cwd) ?? !hasTrustRequiringResources);
	return { projectTrusted, shouldResolveProjectTrust };
}

interface RuntimeBuild {
	startup: RuntimeStartup;
	target: RuntimeTarget;
	saved: WorkingSession | undefined;
	launchedFromRestore: boolean;
	hasExistingSession: boolean;
}

function reloadOptions(
	{ startup, target: { cwd, sessionStartEvent, projectTrustContext }, saved }: RuntimeBuild,
	shouldResolveProjectTrust: boolean,
	projectTrustByCwd: Map<string, boolean>,
	projectTrustDiagnostics: AgentSessionRuntimeDiagnostic[],
): ResourceLoaderReloadOptions | undefined {
	if (saved) {
		const { launch, settings, settingsLayers, flags } = saved;
		return { workingSessionPolicy: { cwd: saved.cwd, launch, settings, settingsLayers, flags } };
	}
	if (!shouldResolveProjectTrust) {
		return undefined;
	}
	const { parsed, trustStore, settings: startupSettingsManager, appMode } = startup;
	const isInitialRuntime = sessionStartEvent === undefined;
	const trustPromptMode = isRuntimeMetadataCommand(parsed) ? "print" : appMode;
	return {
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
	};
}

function canReuseSettings(startup: RuntimeStartup, target: RuntimeTarget, projectTrusted: boolean): boolean {
	return (
		target.sessionStartEvent === undefined &&
		!(startup.appMode === "interactive" && startup.parsed.useTheme !== undefined) &&
		pathsEqual(target.cwd, startup.cwd) &&
		pathsEqual(target.agentDir, startup.agentDir) &&
		projectTrusted === startup.settings.isProjectTrusted()
	);
}

function runtimeSettings(
	{ cwd, agentDir }: RuntimeTarget,
	projectTrusted: boolean,
	saved: WorkingSession | undefined,
): SettingsManager {
	const settings = SettingsManager.create(cwd, agentDir, { projectTrusted });
	if (saved) {
		settings.restoreWorkingSession(saved.settings, saved.settingsLayers);
	}
	return settings;
}

function collectRuntimeDiagnostics(
	{ resourceLoader, settingsManager, diagnostics }: AgentSessionServices,
	projectTrustDiagnostics: AgentSessionRuntimeDiagnostic[],
): AgentSessionRuntimeDiagnostic[] {
	return [
		...projectTrustDiagnostics,
		...diagnostics,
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
}

async function showRuntimeMetadata(
	{ parsed, settingsDiagnostics }: RuntimeStartup,
	{ resourceLoader, modelRuntime }: AgentSessionServices,
	diagnostics: AgentSessionRuntimeDiagnostic[],
): Promise<never> {
	writeDiagnosticsToStderr(deduplicateDiagnostics([...settingsDiagnostics, ...diagnostics]));
	if (parsed.help === true) {
		const flags = resourceLoader
			.getExtensions()
			.extensions.flatMap((extension) => Array.from(extension.flags.values()));
		printHelp(flags);
	} else {
		const pattern = typeof parsed.listModels === "string" ? parsed.listModels : undefined;
		const { listModels } = await loadModelList();
		await listModels(modelRuntime, pattern, AbortSignal.timeout(15_000));
	}
	process.exit(0);
}

function applyPersistence(created: CreateAgentSessionRuntimeResult, { target, saved, startup }: RuntimeBuild): void {
	if (target.sessionStartEvent !== undefined || saved || startup.parsed.persistent !== true) {
		return;
	}
	const { diagnostics } = created;
	try {
		created.session.setPersistent(true);
	} catch (error) {
		diagnostics.push({
			type: "error",
			message: `--persistent: ${error instanceof Error ? error.message : String(error)}`,
		});
	}
}

function finishSession(
	created: CreateAgentSessionRuntimeResult,
	build: RuntimeBuild,
	restoreBranch: boolean,
	modelHasThinking: boolean,
): void {
	const { diagnostics } = created;
	const {
		startup: { parsed },
		launchedFromRestore,
	} = build;
	applyPersistence(created, build);
	created.session.setWorkingSessionReady(false);
	const cliThinkingOverride = parsed.thinking !== undefined || modelHasThinking;
	const applyThinking = !launchedFromRestore && !restoreBranch && cliThinkingOverride;
	if (applyThinking && created.session.model) {
		created.session.setThinkingLevel(created.session.thinkingLevel);
	}
	// "Could not restore model x/y. Using a/b." is set again on /resume and /fork. As a diagnostic, every
	// mode reports it at startup and after each replacement. Without a model, the message is login
	// guidance instead: interactive mode shows it at startup, the other modes exit with it below.
	if (created.modelFallbackMessage !== undefined && created.modelFallbackMessage !== "" && created.session.model) {
		diagnostics.push({ type: "warning", message: created.modelFallbackMessage });
	}
}

// A provider prefix is a scheduling hint only. The normal resolver still owns selection.
function getStartupProvider(parsed: Args, settings: SettingsManager): string | undefined {
	if (parsed.model === undefined || parsed.model === "") {
		return settings.getDefaultProvider();
	}
	if (parsed.provider !== undefined && parsed.provider !== "") {
		return parsed.provider;
	}
	return parsed.apiKey !== undefined && parsed.apiKey !== "" ? undefined : parsed.model.match(/^([^/]+)\//)?.[1];
}

function getNamedModel(parsed: Args, startupProvider: string, settings: SettingsManager): string | undefined {
	if (parsed.model === undefined || parsed.model === "") {
		return settings.getDefaultModel();
	}
	return parsed.provider !== undefined && parsed.provider !== ""
		? parsed.model
		: parsed.model.slice(startupProvider.length + 1);
}

async function prepareModelScope(
	parsed: Args,
	services: AgentSessionServices,
	startupProvider: string | undefined,
	restoring: boolean,
): Promise<string[] | undefined> {
	const modelPatterns = restoring ? undefined : (parsed.models ?? services.settingsManager.getEnabledModels());
	if (startupProvider !== undefined && startupProvider !== "") {
		await waitForModelSelection(parsed, services, startupProvider, modelPatterns);
	}
	return modelPatterns;
}

async function waitForModelSelection(
	parsed: Args,
	{ settingsManager, modelRuntime }: AgentSessionServices,
	startupProvider: string,
	modelPatterns: string[] | undefined,
): Promise<void> {
	const namedModel = getNamedModel(parsed, startupProvider, settingsManager);
	// Fuzzy matches, scopes and fallback all depend on other providers. Never select from a partial list.
	if (
		(modelPatterns !== undefined && modelPatterns.length > 0) ||
		((parsed.model ?? "") === "" && settingsManager.getDefaultProvider() !== startupProvider) ||
		namedModel === undefined ||
		namedModel === "" ||
		!modelRuntime.getModel(startupProvider, namedModel) ||
		!modelRuntime.hasConfiguredAuth(startupProvider)
	) {
		await modelRuntime.waitForStartup();
	}
}

function resolveLaunchModel(
	parsed: Args,
	modelRuntime: ModelRuntime,
	diagnostics: AgentSessionRuntimeDiagnostic[],
): ScopedModel | undefined {
	if (parsed.model === undefined || parsed.model === "") {
		if (parsed.provider !== undefined && parsed.provider !== "") {
			diagnostics.push({
				type: "error",
				message: `--provider requires --model (for example: --provider ${parsed.provider} --model <pattern>)`,
			});
		}
		return undefined;
	}
	const resolved = resolveCliModel({
		cliProvider: parsed.provider,
		cliModel: parsed.model,
		cliThinking: parsed.thinking,
		inlineApiKey: Boolean(parsed.apiKey),
		modelRuntime,
	});
	if (resolved.warning !== undefined && resolved.warning !== "") {
		diagnostics.push({ type: "warning", message: resolved.warning });
	}
	if (resolved.error !== undefined && resolved.error !== "") {
		diagnostics.push({ type: "error", message: resolved.error });
	}
	return resolved.model ? { model: resolved.model, thinkingLevel: resolved.thinkingLevel } : undefined;
}

function resolveScopedModel(
	parsed: Args,
	scopedModels: ScopedModel[],
	{ settingsManager, modelRuntime }: AgentSessionServices,
	diagnostics: AgentSessionRuntimeDiagnostic[],
): ScopedModel {
	const enabledModels = parsed.models ? undefined : settingsManager.getEnabledModels();
	const { scopedModel, warning } = selectScopedInitialModel({
		scopedModels,
		defaultProvider: settingsManager.getDefaultProvider(),
		defaultModelId: settingsManager.getDefaultModel(),
		savedScope: enabledModels && { source: "enabledModels", patterns: enabledModels },
		modelRuntime,
	});
	if (warning !== undefined && warning !== "") {
		diagnostics.push({ type: "warning", message: warning });
	}
	return scopedModel;
}

function toolOptions(parsed: Args): CreateAgentSessionOptions {
	const options: CreateAgentSessionOptions = {};
	if (parsed.noTools === true) {
		options.noTools = "all";
	} else if (parsed.noBuiltinTools === true) {
		options.noTools = "builtin";
	}
	if (parsed.tools) {
		options.tools = [...parsed.tools];
	}
	if (parsed.excludeTools) {
		options.excludeTools = [...parsed.excludeTools];
	}
	return options;
}

function buildSessionOptions(
	parsed: Args,
	scopedModels: ScopedModel[],
	hasExistingSession: boolean,
	services: AgentSessionServices,
	diagnostics: AgentSessionRuntimeDiagnostic[],
): { options: CreateAgentSessionOptions; modelHasThinking: boolean } {
	const options = toolOptions(parsed);
	const launchModel = resolveLaunchModel(parsed, services.modelRuntime, diagnostics);
	let selected = launchModel;
	if (!selected && scopedModels.length > 0 && !hasExistingSession) {
		selected = resolveScopedModel(parsed, scopedModels, services, diagnostics);
	}
	if (selected) {
		options.model = selected.model;
	}
	// Explicit --thinking takes precedence over --model <pattern>:<thinking> and scoped defaults.
	const thinkingLevel = parsed.thinking ?? selected?.thinkingLevel;
	if (thinkingLevel !== undefined) {
		options.thinkingLevel = thinkingLevel;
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
	const modelHasThinking = launchModel?.thinkingLevel !== undefined;
	return { options, modelHasThinking };
}

async function resolveScope(modelPatterns: string[] | undefined, modelRuntime: ModelRuntime) {
	if (!modelPatterns || modelPatterns.length === 0) {
		return { scopedModels: [], diagnostics: [] };
	}
	return resolveModelScopeWithDiagnostics(modelPatterns, modelRuntime, { signal: AbortSignal.timeout(15_000) });
}

interface SessionSelection {
	parsed: Args;
	services: AgentSessionServices;
	diagnostics: AgentSessionRuntimeDiagnostic[];
	modelPatterns: string[] | undefined;
	hasExistingSession: boolean;
	restoreBranch: boolean;
	saved: WorkingSession | undefined;
}

async function resolveSessionOptions({
	parsed,
	services,
	diagnostics,
	modelPatterns,
	hasExistingSession,
	restoreBranch,
	saved,
}: SessionSelection): Promise<{ options: CreateAgentSessionOptions; modelHasThinking: boolean }> {
	const { modelRuntime } = services;
	const { scopedModels, diagnostics: modelScopeDiagnostics } = await resolveScope(modelPatterns, modelRuntime);
	// Returned as diagnostics instead of printed: this factory runs again on /new, /resume and /fork,
	// while the interactive TUI draws on the terminal (#11264).
	diagnostics.push(...modelScopeDiagnostics);
	// A later /resume, /fork or /clone takes its selection from the destination branch.
	// Only --api-key still needs the launch model to identify its provider.
	const { apiKey } = parsed;
	const hasApiKey = apiKey !== undefined && apiKey !== "";
	const sessionArgs =
		saved || (restoreBranch && !hasApiKey)
			? { ...parsed, model: undefined, provider: undefined, thinking: undefined }
			: parsed;
	const { options, modelHasThinking } = buildSessionOptions(
		sessionArgs,
		scopedModels,
		hasExistingSession,
		services,
		diagnostics,
	);

	if (hasApiKey) {
		if (saved?.model) {
			options.model = modelRuntime.getModel(saved.model.provider, saved.model.id);
		}
		if (!options.model) {
			diagnostics.push({
				type: "error",
				message: "--api-key requires a model to be specified via --model, --provider/--model, or --models",
			});
		} else {
			await modelRuntime.setRuntimeApiKey(options.model.provider, apiKey);
		}
	}
	return { options, modelHasThinking };
}

async function createRuntimeSession(
	build: RuntimeBuild,
	services: AgentSessionServices,
	diagnostics: AgentSessionRuntimeDiagnostic[],
	modelPatterns: string[] | undefined,
): Promise<CreateAgentSessionRuntimeResult> {
	const {
		startup,
		target: { sessionManager, sessionStartEvent },
		saved,
		hasExistingSession,
	} = build;
	const { parsed } = startup;
	const isInitialRuntime = sessionStartEvent === undefined;
	const reason = sessionStartEvent?.reason;
	const restoreBranch = hasExistingSession && (reason === "resume" || reason === "fork");
	const { options: sessionOptions, modelHasThinking } = await resolveSessionOptions({
		parsed,
		services,
		diagnostics,
		modelPatterns,
		hasExistingSession,
		restoreBranch,
		saved,
	});
	const { settingsManager } = services;
	if (isInitialRuntime) {
		setCapabilityOverrides(settingsManager.getTerminalCapabilityOverrides());
		applyHttpProxySettings(settingsManager.getGlobalSettings().httpProxy);
		configureHttpDispatcher(settingsManager.getHttpIdleTimeoutMs());
	}

	// These commands need extension flags or the catalog, not a session or its account default.
	if (isRuntimeMetadataCommand(parsed)) {
		return showRuntimeMetadata(startup, services, diagnostics);
	}

	const created = await createSessionFromPreparedServices(
		{
			services,
			sessionManager,
			sessionStartEvent,
			runtimeTrigger: saved && startup.restarting ? "restart" : undefined,
			model: restoreBranch ? undefined : sessionOptions.model,
			thinkingLevel: restoreBranch ? undefined : sessionOptions.thinkingLevel,
			scopedModels: sessionOptions.scopedModels,
			tools: sessionOptions.tools,
			excludeTools: sessionOptions.excludeTools,
			noTools: sessionOptions.noTools,
			customTools: sessionOptions.customTools,
		},
		saved,
	);
	diagnostics.push(...created.diagnostics);
	const result = { ...created, services, diagnostics };
	finishSession(result, build, restoreBranch, modelHasThinking);
	return result;
}

export function createCliRuntimeFactory(
	startup: RuntimeStartup,
	initialState: WorkingSession | undefined,
): { createRuntime: CreateAgentSessionRuntimeFactory; stopAnnouncements: () => void } {
	const { parsed, restoredExtensionFlagValues } = startup;
	const projectTrustByCwd = new Map<string, boolean>();
	// Interactive mode installs and refreshes packages again on /reload, /new, /resume and /fork while the TUI
	// draws on the terminal, where git and npm output would corrupt its screen (#11264). Their output is
	// captured, and until the TUI starts each install is announced on stderr instead.
	let announcePackageInstalls = startup.appMode === "interactive";
	const onPackageProgress = (event: ProgressEvent) => {
		if (announcePackageInstalls && event.type === "start" && event.message !== undefined && event.message !== "") {
			console.error(chalk.dim(event.message));
		}
	};
	const resourceLoaderOptions = createResourceOptions(startup, initialState?.launch, onPackageProgress);
	const launchedFromRestore = initialState !== undefined;
	let pendingRestore = initialState;
	let startupSettingsReused = false;
	const createRuntime: CreateAgentSessionRuntimeFactory = async (target) => {
		const { cwd, agentDir, sessionManager, sessionStartEvent } = target;
		const isInitialRuntime = sessionStartEvent === undefined;
		// Do not retain conversation history in the factory after initial restore.
		const saved = isInitialRuntime ? pendingRestore : undefined;
		pendingRestore = undefined;
		const projectTrustDiagnostics: AgentSessionRuntimeDiagnostic[] = [];
		const { projectTrusted, shouldResolveProjectTrust } = resolveTrust(cwd, startup, projectTrustByCwd);
		const reuse = !startupSettingsReused && canReuseSettings(startup, target, projectTrusted);
		const settingsManager = reuse ? startup.settings : runtimeSettings(target, projectTrusted, saved);
		startupSettingsReused ||= reuse;
		const hasExistingSession = sessionManager.buildSessionContext().messages.length > 0;
		const build = { startup, target, saved, launchedFromRestore, hasExistingSession };
		const canPrioritizeProvider =
			isInitialRuntime && !saved && !hasExistingSession && !isRuntimeMetadataCommand(parsed);
		const startupProvider = canPrioritizeProvider ? getStartupProvider(parsed, settingsManager) : undefined;
		const services = await createAgentSessionServices({
			cwd,
			agentDir,
			settingsManager,
			startupProvider,
			modelRuntimeSignal: AbortSignal.timeout(15_000),
			extensionFlagValues: parsed.unknownFlags,
			restoredExtensionFlagValues,
			resourceLoaderReloadOptions: reloadOptions(
				build,
				shouldResolveProjectTrust,
				projectTrustByCwd,
				projectTrustDiagnostics,
			),
			resourceLoaderOptions,
		});
		if (saved && services.workingSessionResourcesPrepared) {
			// SDK hydration must see the same flags as resource preparation, without replaying a
			// removed flag, an old type, or a saved value overridden by a fresh CLI argument.
			saved.flags = services.workingSessionResourcesPrepared.flags;
			restoredExtensionFlagValues?.clear();
			for (const [name, value] of saved.flags) {
				restoredExtensionFlagValues?.set(name, value);
			}
		}
		const modelPatterns = await prepareModelScope(parsed, services, startupProvider, saved !== undefined);
		const diagnostics = collectRuntimeDiagnostics(services, projectTrustDiagnostics);
		return createRuntimeSession(build, services, diagnostics, modelPatterns);
	};
	return {
		createRuntime,
		stopAnnouncements: () => {
			announcePackageInstalls = false;
		},
	};
}
