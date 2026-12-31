import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Agent, type AgentMessage, setDefaultStreamFn, type ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Api, ModelsSimpleStreamOptions } from "@earendil-works/pi-ai";
import { clampThinkingLevel, type Message, type Model, streamSimple } from "@earendil-works/pi-ai/compat";
import type { ProviderCompat } from "@earendil-works/pi-ai/providers/compat-schema";
import { isModelType } from "@earendil-works/pi-ai/utils/model-operations";
import { getAgentDir } from "../config.ts";
import { resolvePath } from "../utils/paths.ts";
import { AgentSession, markRuntimeStreamFunction, restoreAdmittedWorkingSession } from "./agent-session.ts";
import type { AgentSessionRuntimeDiagnostic } from "./agent-session-services.ts";
import { formatNoModelsAvailableMessage } from "./auth-guidance.ts";
import { handleBillingResponse } from "./billing.ts";
import { CacheWarmer } from "./cache-warmer.ts";
import { getClientIdentity } from "./client-identity.ts";
import { DEFAULT_THINKING_LEVEL } from "./defaults.ts";
import type { ExtensionRunner, LoadExtensionsResult, SessionStartEvent, ToolDefinition } from "./extensions/index.ts";
import { applyProviderRegistrations } from "./extensions/provider-registrations.ts";
import { GoogleApiRoute } from "./google-api.ts";
import { getSessionHttpFetch } from "./http-dispatcher.ts";
import { createToolNameMatcher, isMcpToolName } from "./mcp-servers.ts";
import { convertToLlm } from "./messages.ts";
import { findInitialModel } from "./model-resolver.ts";
import { ModelRuntime } from "./model-runtime.ts";
import { extractPromptProgress } from "./prompt-progress.ts";
import type { ResourceLoader } from "./resource-loader.ts";
import { DefaultResourceLoader, getResourceLoaderMethods } from "./resource-loader.ts";
import type { RuntimeRecordData } from "./runtime-record.ts";
import { activeSessionBranch, getDefaultSessionDirPath, SessionManager } from "./session-manager.ts";
import {
	applyToolModifiers,
	DEFAULT_TOOL_NAMES,
	getToolListError,
	isToolModifier,
	SettingsManager,
} from "./settings-manager.ts";
import { time } from "./timings.ts";
import {
	createBashTool,
	createCodingTools,
	createEditTool,
	createFindTool,
	createGrepTool,
	createLsTool,
	createPowerShellTool,
	createReadOnlyTools,
	createReadTool,
	createWriteTool,
	withFileMutationQueue,
	withFileMutationQueues,
} from "./tools/index.ts";
import { getBranchSelection } from "./virtual-models.ts";
import {
	openAdmittedWorkingSession,
	openWorkingSession,
	resolveWorkingSession,
	type WorkingSession,
	workingSessionResourcesMatch,
} from "./working-session.ts";

// Preserve the pre-0.81 fallback for extensions that construct Agent instances
// or invoke low-level agent loops without supplying streamFn. Agent core remains
// provider-agnostic and does not import pi-ai/compat itself.
setDefaultStreamFn(streamSimple);

const BUILTIN_EXTENSION_TOOL_FACTORIES = new Map<string, string>([
	["codemode", "createCodemodeExtension()"],
	["tool_search", "createToolSearchExtension()"],
	["background_command", "createBackgroundCommandExtension()"],
	["change_dir", "createChangeWorkingDirExtension()"],
]);

function getBuiltinExtensionFactoryForTool(name: string): string | undefined {
	const direct = BUILTIN_EXTENSION_TOOL_FACTORIES.get(name);
	if (direct) return direct;
	if (!name.includes("*") && isMcpToolName(name)) return "createMcpExtension()";
	return undefined;
}

function collectUnloadedBuiltinExtensionToolDiagnostics(
	requestedTools: readonly string[],
	isExcludedTool: ((name: string) => boolean) | undefined,
	extensionsResult: LoadExtensionsResult,
	customTools: readonly ToolDefinition[] | undefined,
): AgentSessionRuntimeDiagnostic[] {
	const diagnostics: AgentSessionRuntimeDiagnostic[] = [];
	for (const name of requestedTools) {
		const factory = getBuiltinExtensionFactoryForTool(name);
		if (!factory || isExcludedTool?.(name)) continue;
		const isRegistered =
			extensionsResult.extensions.some(
				(ext) => ext.tools.has(name) || (factory === "createMcpExtension()" && ext.commands.has("mcp")),
			) || customTools?.some((tool) => tool.name === name);
		if (!isRegistered) {
			diagnostics.push({
				type: "warning",
				message: `Tool "${name}" was requested in tools, but its built-in extension is not loaded (SDK hosts add ${factory} to DefaultResourceLoader extensionFactories).`,
			});
		}
	}
	return diagnostics;
}

export interface CreateAgentSessionOptions {
	/** Native complete-state resume, validated before services or resource construction. */
	workingSession?: WorkingSession | string;
	/** Working directory for project-local discovery. Default: process.cwd() */
	cwd?: string;
	/** Global config directory. Default: ~/.pi/agent */
	agentDir?: string;

	/** Canonical model/auth runtime. Defaults to a runtime using agentDir/auth.json and models.json. */
	modelRuntime?: ModelRuntime;

	/**
	 * Model to use. Default: restore the branch model, then try the saved default,
	 * provider recommendations or built-in defaults, then the first available model.
	 */
	model?: Model<any>;
	/** Thinking level. Default: from settings, else 'medium' (clamped to model capabilities) */
	thinkingLevel?: ThinkingLevel;
	/** Override this branch's persistent reasoning mode for this session only. */
	persistent?: boolean;
	/** Models available for cycling (Ctrl+P in interactive mode) */
	scopedModels?: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>;

	/**
	 * Optional default tool suppression mode when no explicit allowlist is provided.
	 *
	 * - "all": start with no tools enabled
	 * - "builtin": disable the default built-in tools (read, bash, edit, write)
	 *   but keep extension/custom tools enabled
	 */
	noTools?: "all" | "builtin";
	/**
	 * Optional allowlist of tool names or patterns, where `*` matches any characters.
	 *
	 * When omitted, pi uses the resolved `defaultTools` setting for the initial
	 * selection when configured. Otherwise it enables the default built-in tools
	 * (read, bash, edit, write). Extension/custom tools remain enabled unless
	 * `noTools` changes that default or a `-name` entry of the setting removes
	 * them. When provided, only matching tools are enabled. MCP tools stay
	 * registered for codemode and tool search unless an entry starts with
	 * `mcp__`; then only matching MCP tools are kept. An empty list, like
	 * `noTools: "all"`, disables MCP tools too.
	 *
	 * A list of only `+name` and `-name` entries is not an allowlist: it adds tools
	 * to or removes them from the default selection, like the `defaultTools` setting.
	 * These entries take exact names. Mixing them with plain entries throws.
	 */
	tools?: string[];
	/**
	 * Optional denylist of tool names or patterns to disable. Applies after `tools` when both are
	 * provided, MCP tools included.
	 */
	excludeTools?: string[];
	/** Custom tools to register (in addition to built-in tools). */
	customTools?: ToolDefinition[];

	/** Resource loader. When omitted, DefaultResourceLoader is used. */
	resourceLoader?: ResourceLoader;
	/** Services hosts that already restored settings before discovery may reuse those resources. */
	workingSessionResourcesPrepared?: Pick<
		WorkingSession,
		"cwd" | "launch" | "settings" | "settingsLayers" | "flags"
	> & {
		/** Original flags, before services dropped incompatible values and values overridden by the host. */
		sourceFlags?: WorkingSession["flags"];
	};

	/** Session manager. Default: SessionManager.create(cwd) */
	sessionManager?: SessionManager;

	/** Settings manager. Default: SettingsManager.create(cwd, agentDir) */
	settingsManager?: SettingsManager;
	/** Session start event metadata for extension runtime startup. */
	sessionStartEvent?: SessionStartEvent;
	/** Override the initial `pi.runtime` trigger while keeping `sessionStartEvent.reason` unchanged. */
	runtimeTrigger?: RuntimeRecordData["trigger"];
}

/** Result from createAgentSession */
export interface CreateAgentSessionResult {
	/** The created session */
	session: AgentSession;
	/** Extensions result (for UI context setup in interactive mode) */
	extensionsResult: LoadExtensionsResult;
	/** Non-fatal setup diagnostics collected while creating the session */
	diagnostics: AgentSessionRuntimeDiagnostic[];
	/** Model discovery or restoration warning, or login guidance if no model is available. */
	modelFallbackMessage?: string;
}

// Re-exports

export * from "./agent-session-runtime.ts";
export type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionFactory,
	InlineExtension,
	SlashCommandInfo,
	SlashCommandSource,
	ToolDefinition,
} from "./extensions/index.ts";
export type { PromptTemplate } from "./prompt-templates.ts";
export type { Skill } from "./skills.ts";
export type { Tool } from "./tools/index.ts";

export {
	withFileMutationQueue,
	withFileMutationQueues,
	// Tool factories (for custom cwd)
	createCodingTools,
	createReadOnlyTools,
	createReadTool,
	createBashTool,
	createEditTool,
	createWriteTool,
	createGrepTool,
	createFindTool,
	createLsTool,
	createPowerShellTool,
};

// Session projection reconstructs custom, summary, and edited entries as new objects when
// finalized context refreshes (and custom messages can pick up a slightly newer persistence
// timestamp on flush). Treat structurally unchanged projections as the same prefix message.
function sameProjectedMessage(current: AgentMessage, captured: AgentMessage): boolean {
	if (current === captured) return true;
	if (current.role !== captured.role) return false;
	if (current.role === "custom" && captured.role === "custom") {
		return (
			current.customType === captured.customType &&
			current.display === captured.display &&
			isDeepStrictEqual(current.content, captured.content) &&
			isDeepStrictEqual(current.details, captured.details)
		);
	}
	return isDeepStrictEqual(current, captured);
}

// Helper Functions

function getDefaultAgentDir(): string {
	return getAgentDir();
}

/**
 * Create an AgentSession with the specified options.
 *
 * @example
 * ```typescript
 * import { getBuiltinModel } from "@earendil-works/pi-ai/providers/all";
 * import {
 *   createAgentSession, DefaultResourceLoader, getAgentDir, SessionManager, SettingsManager,
 * } from "@earendil-works/pi-coding-agent";
 *
 * // Minimal - uses defaults
 * const { session } = await createAgentSession();
 *
 * // With explicit model
 * const myModel = getBuiltinModel("google", "gemini-4-neon");
 * const { session: explicitSession } = await createAgentSession({
 *   model: myModel,
 *   thinkingLevel: "xhigh",
 * });
 *
 * // Continue previous session
 * const { session: resumedSession, modelFallbackMessage } = await createAgentSession({
 *   sessionManager: SessionManager.continueRecent(process.cwd()),
 * });
 *
 * // Full control
 * const cwd = process.cwd();
 * const settingsManager = SettingsManager.create(cwd);
 * const loader = new DefaultResourceLoader({ cwd, agentDir: getAgentDir(), settingsManager });
 * await loader.reload();
 * const { session: customSession } = await createAgentSession({
 *   model: myModel,
 *   settingsManager,
 *   tools: ["read", "bash"],
 *   resourceLoader: loader,
 *   sessionManager: SessionManager.inMemory(),
 * });
 * ```
 */
export async function createAgentSession(options: CreateAgentSessionOptions = {}): Promise<CreateAgentSessionResult> {
	const result = await createAgentSessionWithDiagnostics(options);
	for (const diagnostic of result.diagnostics) {
		if (diagnostic.type === "warning") {
			console.warn(diagnostic.message);
		}
	}
	return result;
}

export async function createAgentSessionWithDiagnostics(
	options: CreateAgentSessionOptions = {},
	cliRestore?: { state: WorkingSession; manager: SessionManager },
): Promise<CreateAgentSessionResult> {
	let resourceLoader = options.resourceLoader;
	const explicitAgentDir = options.agentDir;
	const {
		getWorkingSessionResources,
		reload,
		native: nativeResourceLoader,
	} = getResourceLoaderMethods(resourceLoader);
	const saved =
		cliRestore?.state ??
		resolveWorkingSession(options.workingSession, {
			fallbackAgentDir: explicitAgentDir !== undefined ? resolvePath(explicitAgentDir) : undefined,
			deferHistory: nativeResourceLoader,
		});
	const nativeRestore = nativeResourceLoader && saved?.launch !== undefined;
	if (saved && resourceLoader && !getWorkingSessionResources)
		throw new Error("Native working-session restore requires ResourceLoader persistence support");
	if (saved && !saved.launch) {
		if (!resourceLoader || !getWorkingSessionResources || !explicitAgentDir)
			throw new Error(
				"Launch-less native restore requires an explicit persistence-capable ResourceLoader and agentDir",
			);
		saved.launch = {
			agentDir: resolvePath(explicitAgentDir),
			...getWorkingSessionResources.call(resourceLoader),
		};
	}
	// Only the native launch-bearing path has no caller callback between admission and ownership.
	const cwd = resolvePath(saved?.cwd ?? options.cwd ?? options.sessionManager?.getCwd() ?? process.cwd());
	const agentDir = resolvePath(saved?.launch?.agentDir ?? explicitAgentDir ?? getDefaultAgentDir());
	const savedManager = saved
		? nativeRestore
			? (cliRestore?.manager ?? openAdmittedWorkingSession(saved, agentDir))
			: openWorkingSession(saved, agentDir)
		: undefined;
	if (saved && options.sessionManager && options.sessionManager.getSessionId() !== saved.header.id)
		throw new Error("Working session and supplied SessionManager identity disagree");

	if (saved?.launch?.offline !== undefined) {
		if (saved.launch.offline) process.env.PI_OFFLINE = "1";
		else delete process.env.PI_OFFLINE;
	}

	const authPath = join(agentDir, "auth.json");
	const modelsPath = join(agentDir, "models.json");
	const ownsModelRuntime = options.modelRuntime === undefined;
	const modelRuntimePromise = options.modelRuntime
		? Promise.resolve(options.modelRuntime)
		: ModelRuntime.create({ authPath, modelsPath });
	// Prevent an unhandled rejection if settings/session/resource setup throws before Promise.all awaits it.
	modelRuntimePromise.catch(() => {});

	let resolvedModelRuntime: ModelRuntime | undefined;
	let ownedRuntimeTaken = false;
	try {
		const settingsManager =
			options.settingsManager ??
			SettingsManager.create(cwd, agentDir, { projectTrusted: saved?.launch?.trustProject });
		if (saved) {
			if (saved.launch?.trustProject !== undefined) settingsManager.setProjectTrusted(saved.launch.trustProject);
			settingsManager.restoreWorkingSession(saved.settings, saved.settingsLayers);
		}
		const sessionManager =
			savedManager ??
			options.sessionManager ??
			SessionManager.create(cwd, getDefaultSessionDirPath(cwd, agentDir), { agentDir });

		const reloadOptions = saved
			? nativeResourceLoader
				? {
						workingSessionPolicy: {
							cwd: saved.cwd,
							launch: saved.launch,
							settings: saved.settings,
							settingsLayers: saved.settingsLayers,
							flags: saved.flags,
						},
					}
				: { workingSession: saved }
			: undefined;
		let resourceReloadPromise: Promise<void> = Promise.resolve();
		if (!resourceLoader) {
			resourceLoader = new DefaultResourceLoader({
				cwd,
				agentDir,
				settingsManager,
			});
			resourceReloadPromise = reload.call(resourceLoader, reloadOptions).then(() => {
				time("resourceLoader.reload");
			});
		} else if (saved) {
			const prepared = options.workingSessionResourcesPrepared;
			if (
				prepared &&
				(workingSessionResourcesMatch(saved, prepared) ||
					(prepared.sourceFlags &&
						workingSessionResourcesMatch(saved, { ...prepared, flags: prepared.sourceFlags })))
			) {
				saved.flags = prepared.flags;
			} else {
				resourceReloadPromise = reload.call(resourceLoader, reloadOptions);
			}
		}
		const [modelRuntime] = await Promise.all([modelRuntimePromise, resourceReloadPromise]);
		resolvedModelRuntime = modelRuntime;
		if (saved?.launch?.offline !== undefined) modelRuntime.setOffline(saved.launch.offline);

		// Direct SDK hosts need factory registrations before native model selection too.
		const extensions = resourceLoader.getExtensions();
		let model = options.model;
		const registrationErrors = await applyProviderRegistrations(extensions.runtime, modelRuntime, () => {
			// Deliberate factory registration refreshes the selection, as native runner binding does.
			if (model) model = modelRuntime.getModel(model.provider, model.id) ?? model;
		});
		extensions.errors.push(...registrationErrors.map((error) => ({ path: error.extensionPath, error: error.error })));
		if (saved && extensions.errors.length)
			throw new Error(
				`Cannot restore native extensions: ${extensions.errors.map(({ path, error }) => `${path}: ${error}`).join("; ")}`,
			);

		// Check if session has existing data to restore
		const existingSession = sessionManager.buildSessionContext();
		const hasExistingSession = existingSession.messages.length > 0;
		const activeBranchPath = saved ? undefined : activeSessionBranch(sessionManager).path;
		const hasThinkingEntry = activeBranchPath?.some((entry) => entry.type === "thinking_level_change") ?? false;

		const explainUnavailable = (provider: string, modelId: string) =>
			modelRuntime.explainModelUnavailability(provider, modelId).explanation;
		if (saved) {
			model = saved.model ? modelRuntime.getModel(saved.model.provider, saved.model.id) : undefined;
			if (saved.model && !model)
				throw new Error(
					`Saved model ${saved.model.provider}/${saved.model.id} is not registered (${explainUnavailable(saved.model.provider, saved.model.id)})`,
				);
		}
		let modelFallbackMessage: string | undefined;

		// Assistant messages name the physical model that answered, so a virtual selection is only in
		// model_change entries.
		const sessionModel =
			!saved && !model && activeBranchPath
				? getBranchSelection(activeBranchPath, (provider, modelId) => modelRuntime.getModel(provider, modelId))
				: undefined;

		if (!saved && !model) {
			const defaultProvider = settingsManager.getDefaultProvider();
			const defaultModelId = settingsManager.getDefaultModel();
			const result = await findInitialModel({
				scopedModels: [],
				isContinuing: hasExistingSession,
				sessionModel: hasExistingSession ? sessionModel : undefined,
				defaultProvider,
				defaultModelId,
				defaultThinkingLevel: settingsManager.getDefaultThinkingLevel(),
				modelThinkingLevels: settingsManager.getAllModelThinkingLevels(),
				modelRuntime,
			});
			model = result.model;
			modelFallbackMessage = result.fallbackMessage;
			if (!model) {
				modelFallbackMessage = [modelFallbackMessage, formatNoModelsAvailableMessage()].filter(Boolean).join(" ");
			} else {
				// findInitialModel prefers a usable session model over the saved default; only report a refused
				// default when neither the session model nor the saved default was selected.
				const restoredSessionModel =
					hasExistingSession &&
					sessionModel !== undefined &&
					model.provider === sessionModel.provider &&
					model.id === sessionModel.modelId;
				if (
					!modelFallbackMessage &&
					!restoredSessionModel &&
					defaultProvider &&
					defaultModelId &&
					(model.provider !== defaultProvider || model.id !== defaultModelId)
				) {
					modelFallbackMessage = `Could not use saved default model ${defaultProvider}/${defaultModelId} (${explainUnavailable(defaultProvider, defaultModelId)})`;
				}
				if (modelFallbackMessage) {
					modelFallbackMessage += modelFallbackMessage.endsWith(".")
						? ` Using ${model.provider}/${model.id}`
						: `. Using ${model.provider}/${model.id}`;
				}
			}
		}

		let thinkingLevel = saved?.thinkingLevel ?? options.thinkingLevel;

		// If session has data, restore thinking level from it
		if (thinkingLevel === undefined && hasExistingSession) {
			thinkingLevel = hasThinkingEntry
				? (existingSession.thinkingLevel as ThinkingLevel)
				: (settingsManager.getDefaultThinkingLevel() ?? DEFAULT_THINKING_LEVEL);
		}

		// Fall back to per-model override, then global default
		if (thinkingLevel === undefined && model) {
			const perModel = settingsManager.getModelThinkingLevel(model.provider, model.id);
			if (perModel) {
				thinkingLevel = perModel;
			}
		}
		if (thinkingLevel === undefined) {
			thinkingLevel = settingsManager.getDefaultThinkingLevel() ?? DEFAULT_THINKING_LEVEL;
		}

		// Clamp to model capabilities
		if (!model) {
			thinkingLevel = "off";
		} else {
			thinkingLevel = clampThinkingLevel(model, thinkingLevel) as ThinkingLevel;
		}

		if (saved && thinkingLevel !== saved.thinkingLevel)
			throw new Error("Saved thinking level is unsupported by the current model");
		const scopedModels = saved
			? saved.scopedModels.flatMap((scope) => {
					const model = modelRuntime.getModel(scope.provider, scope.id);
					return model ? [{ model, thinkingLevel: scope.thinkingLevel }] : [];
				})
			: options.scopedModels;

		const toolListError = !saved && options.tools ? getToolListError(options.tools) : undefined;
		if (toolListError) throw new Error(`Invalid tools option: ${toolListError}`);
		const defaultToolNames = options.noTools ? [] : (settingsManager.getDefaultTools() ?? DEFAULT_TOOL_NAMES);
		// A `tools` list of only `+name`/`-name` entries changes the default selection instead of
		// replacing it, like the `defaultTools` setting.
		const toolModifiers = saved
			? saved.defaultToolModifiers
			: options.tools?.some(isToolModifier)
				? options.tools
				: undefined;
		const selectedToolNames = toolModifiers ? applyToolModifiers(defaultToolNames, toolModifiers) : options.tools;
		const allowedToolNames = saved
			? saved.allowedTools
			: toolModifiers
				? options.noTools === "all"
					? selectedToolNames
					: undefined
				: (options.tools ?? (options.noTools === "all" ? [] : undefined));
		const excludedToolNames = saved ? saved.excludedTools : options.excludeTools;
		const isExcludedTool = excludedToolNames ? createToolNameMatcher(excludedToolNames) : undefined;
		const initialActiveToolNames = (saved?.activeTools ?? selectedToolNames ?? defaultToolNames).filter(
			(name) => !isExcludedTool?.(name),
		);
		const diagnostics =
			!saved && options.tools
				? collectUnloadedBuiltinExtensionToolDiagnostics(
						toolModifiers ? applyToolModifiers([], toolModifiers) : [...new Set(options.tools)],
						isExcludedTool,
						extensions,
						options.customTools,
					)
				: [];

		// Create convertToLlm wrapper that filters images if blockImages is enabled (defense-in-depth)
		const convertToLlmWithBlockImages = (messages: AgentMessage[]): Message[] => {
			const converted = convertToLlm(messages);
			// Check setting dynamically so mid-session changes take effect
			if (!settingsManager.getBlockImages()) {
				return converted;
			}
			// Filter out ImageContent from all messages, replacing with text placeholder
			return converted.map((msg) => {
				if (msg.role === "user" || msg.role === "toolResult") {
					const content = msg.content;
					if (Array.isArray(content)) {
						const hasImages = content.some((c) => c.type === "image");
						if (hasImages) {
							const filteredContent = content
								.map((c) =>
									c.type === "image" ? { type: "text" as const, text: "Image reading is disabled." } : c,
								)
								.filter(
									(c, i, arr) =>
										// Dedupe consecutive "Image reading is disabled." texts
										!(
											c.type === "text" &&
											c.text === "Image reading is disabled." &&
											i > 0 &&
											arr[i - 1].type === "text" &&
											(arr[i - 1] as { type: "text"; text: string }).text === "Image reading is disabled."
										),
								);
							return { ...msg, content: filteredContent };
						}
					}
				}
				return msg;
			});
		};

		const extensionRunnerRef: { current?: ExtensionRunner } = {};
		const sessionRef: { current?: AgentSession } = {};
		const emitBeforeProviderRequest = async (
			payload: unknown,
			model: Model<Api>,
			cacheWarm = false,
		): Promise<unknown> => {
			const runner = extensionRunnerRef.current;
			if (!runner?.hasHandlers("before_provider_request")) return payload;
			return runner.emitBeforeProviderRequest(payload, model, cacheWarm ? { cacheWarm: true } : undefined);
		};
		const emitProviderStreamEvent = async (data: unknown, model: Model<Api>, cacheWarm = false): Promise<void> => {
			if (!cacheWarm) {
				const progress = extractPromptProgress(data);
				if (progress) {
					sessionRef.current?.notifyPromptProgress(progress);
				}
			}
			const runner = extensionRunnerRef.current;
			if (!runner?.hasHandlers("provider_stream_event", model.provider)) return;
			await runner.emit(
				{
					data,
					type: "provider_stream_event",
					provider: model.provider,
					api: model.api,
					model: model.id,
					...(cacheWarm ? { cacheWarm: true as const } : {}),
				},
				model,
			);
		};
		const cacheWarmer = new CacheWarmer(
			modelRuntime,
			sessionManager,
			() => settingsManager.getCacheWarmingMode(),
			async (event) => extensionRunnerRef.current?.emitCacheWarmingDecision(event) ?? event.action,
			(replayOptions, { streaming }) =>
				streaming
					? {
							...replayOptions,
							onPayload: (payload, model) => emitBeforeProviderRequest(payload, model, true),
							onProviderStreamEvent: (data, model) => emitProviderStreamEvent(data, model, true),
						}
					: replayOptions,
		);
		const buildRequestOptions = (
			model: Model<Api>,
			options: ModelsSimpleStreamOptions = {},
		): ModelsSimpleStreamOptions => {
			const providerRetrySettings = settingsManager.getProviderRetrySettings();
			const httpIdleTimeoutMs = settingsManager.getHttpIdleTimeoutMs();
			const effectiveTimeoutMs = httpIdleTimeoutMs === 0 ? 2147483647 : httpIdleTimeoutMs;
			const headerRunner = extensionRunnerRef.current;
			const sessionFetch =
				options.fetch === undefined && model.api !== "bedrock-converse-stream"
					? getSessionHttpFetch({
							httpIdleTimeoutMs,
							httpProxy: settingsManager.getGlobalSettings().httpProxy,
						})
					: undefined;
			return {
				...options,
				transport: options.transport ?? settingsManager.getTransport(),
				...(sessionFetch !== undefined ? { fetch: sessionFetch } : {}),
				...(options.reasoningSummary !== undefined
					? {}
					: settingsManager.getHideThinkingBlock()
						? { reasoningSummary: null }
						: {}),
				...(options.thinkingDisplay !== undefined
					? {}
					: settingsManager.getHideThinkingBlock()
						? { thinkingDisplay: "omitted" as const }
						: {}),
				timeoutMs: options.timeoutMs ?? providerRetrySettings.timeoutMs ?? effectiveTimeoutMs,
				websocketConnectTimeoutMs:
					options.websocketConnectTimeoutMs ?? settingsManager.getWebSocketConnectTimeoutMs(),
				maxRetries: options.maxRetries ?? providerRetrySettings.maxRetries,
				maxRetryDelayMs: options.maxRetryDelayMs ?? providerRetrySettings.maxRetryDelayMs,
				// Replaces the agent loop's default identity.
				identity: getClientIdentity(),
				transformHeaders: async (headers, preparedModel) =>
					headerRunner?.hasHandlers("before_provider_headers")
						? headerRunner.emitBeforeProviderHeaders(
								headers,
								isModelType(preparedModel, "chat") ? preparedModel : undefined,
							)
						: headers,
			};
		};
		// Warm only requests for the selected model. Requests a virtual selection routed, or that an
		// extension redirected, may not be repeated by the next request, so warming them could be wasted.
		const cacheContextIsCurrent = (requestModel: Model<Api>) => {
			const { messages, thinkingLevel, persistent } = agent.state;
			const compat: ProviderCompat | undefined = requestModel.compat;
			return () => {
				const currentModel = agent.state.model;
				const currentMessages = agent.state.messages;
				return (
					currentModel.provider === requestModel.provider &&
					currentModel.id === requestModel.id &&
					agent.state.persistent === persistent &&
					// In-conversation effort changes preserve the prefix unless thinking switches on or off.
					(compat?.supportsMidConvoEffort
						? (agent.state.thinkingLevel === "off") === (thinkingLevel === "off")
						: agent.state.thinkingLevel === thinkingLevel) &&
					messages.length <= currentMessages.length &&
					messages.every((message, index) => sameProjectedMessage(currentMessages[index], message))
				);
			};
		};
		const transformProviderPayload: NonNullable<ModelsSimpleStreamOptions["onPayload"]> = (payload, model) =>
			emitBeforeProviderRequest(payload, model, false);
		const handleProviderResponse: NonNullable<ModelsSimpleStreamOptions["onResponse"]> = async (response, model) => {
			const billingWarning = handleBillingResponse(session, model, response);
			const runner = extensionRunnerRef.current;
			if (billingWarning) runner?.getUIContext().notify(billingWarning, "warning");
			if (!runner?.hasHandlers("after_provider_response")) return;
			await runner.emit(
				{ type: "after_provider_response", status: response.status, headers: response.headers },
				model,
			);
		};
		const handleProviderStreamEvent: NonNullable<ModelsSimpleStreamOptions["onProviderStreamEvent"]> = (
			data,
			model,
		) => emitProviderStreamEvent(data, model, false);

		// A fork sends the id of the session its conversation was copied from (see SessionHeader).
		const cacheSessionId = sessionManager.getCacheSessionId();
		const googleApi = new GoogleApiRoute(agentDir);
		const agent = new Agent({
			initialState: {
				systemPrompt: "",
				model,
				thinkingLevel,
				persistent: saved?.persistent ?? sessionManager.getPersistent(),
				tools: [],
				messages: existingSession.messages,
			},
			convertToLlm: convertToLlmWithBlockImages,
			resolveNativeTool: (call, context) => modelRuntime.video.client.toolForCall(call, context.messages),
			streamFn: async (model, context, options) => {
				const requestModel = await googleApi.resolve(model, options?.signal);
				const requestOptions = buildRequestOptions(requestModel, options);
				// Compaction and summaries use their own routing ids; only session requests
				// replace the cache entry, so warming restarts from them. Keep warming while
				// the current transcript still extends the request's prefix. Agent state may
				// shallow-copy the messages array or refresh the model object without changing
				// the provider request, so top-level object identity is not a valid cache key.
				// A summary block request repeats an earlier request of the session; it replaces nothing.
				if (options?.sessionId === cacheSessionId && !options.providerSummary) {
					const isCurrent = cacheContextIsCurrent(model);
					cacheWarmer.cancel();
					return modelRuntime.streamSimple(
						requestModel,
						context,
						requestOptions,
						(preparedModel, preparedOptions) => {
							if (requestOptions.signal?.aborted) return;
							cacheWarmer.start({ model: requestModel, context, options: requestOptions }, isCurrent, {
								model: preparedModel,
								options: preparedOptions,
							});
						},
					);
				}
				return modelRuntime.streamSimple(requestModel, context, requestOptions);
			},
			onPayload: transformProviderPayload,
			onResponse: handleProviderResponse,
			onProviderStreamEvent: handleProviderStreamEvent,
			sessionId: cacheSessionId,
			transformContext: async (messages, _signal, receiptCopies) => {
				const runner = extensionRunnerRef.current;
				if (!runner) return messages;
				return runner.emitContext(messages, receiptCopies);
			},
			steeringMode: settingsManager.getSteeringMode(),
			followUpMode: settingsManager.getFollowUpMode(),
			transport: settingsManager.getTransport(),
			thinkingBudgets: settingsManager.getThinkingBudgets(),
			maxRetryDelayMs: settingsManager.getProviderRetrySettings().maxRetryDelayMs,
		});
		// This stream resolves auth through modelRuntime, so summaries must not pre-resolve it (#11520).
		markRuntimeStreamFunction(agent.streamFunction, modelRuntime, googleApi);

		// Complete-state startup must not append metadata to the saved journal.
		if (!saved && hasExistingSession) {
			if (!hasThinkingEntry) {
				sessionManager.appendThinkingLevelChange(thinkingLevel);
			}
		} else if (!saved) {
			// Save initial model and thinking level for new sessions so they can be restored on resume
			if (model) {
				sessionManager.appendModelChange(model.provider, model.id);
			}
			sessionManager.appendThinkingLevelChange(thinkingLevel);
		}

		if (model) await modelRuntime.refreshChatGPTSignIn(model);
		const session = new AgentSession({
			agent,
			sessionManager,
			agentDir,
			settingsManager,
			cwd,
			scopedModels,
			resourceLoader,
			customTools: options.customTools,
			modelRuntime,
			ownsModelRuntime,
			cacheWarmer,
			initialActiveToolNames,
			usesDefaultTools:
				saved?.usesDefaultTools ??
				((options.tools === undefined || toolModifiers !== undefined) && !options.noTools),
			defaultToolModifiers: toolModifiers,
			allowedToolNames,
			excludedToolNames,
			extensionRunnerRef,
			sessionStartEvent: options.sessionStartEvent,
			runtimeTrigger: options.runtimeTrigger,
		});
		ownedRuntimeTaken = true;
		sessionRef.current = session;
		try {
			if (!saved && options.persistent !== undefined) session.setPersistent(options.persistent);

			if (getWorkingSessionResources)
				session.workingSessionLaunch = { agentDir, ...getWorkingSessionResources.call(resourceLoader) };
			if (saved) {
				if (nativeRestore) restoreAdmittedWorkingSession(session, saved);
				else session.restoreWorkingSession(saved);
			}
			const target = session.routedModel?.model ?? session.model;
			if (target) await googleApi.refresh(target);
			const extensionsResult = resourceLoader.getExtensions();

			return {
				session,
				extensionsResult,
				diagnostics,
				modelFallbackMessage,
			};
		} catch (error) {
			sessionRef.current = undefined;
			try {
				await session.dispose();
			} catch {
				// Preserve the original initialization failure.
			}
			throw error;
		}
	} catch (error) {
		if (ownsModelRuntime && !ownedRuntimeTaken) {
			if (resolvedModelRuntime) {
				try {
					await resolvedModelRuntime.dispose();
				} catch {
					// Preserve the original initialization failure.
				}
			} else {
				void modelRuntimePromise.then(
					(rt) => rt.dispose().catch(() => {}),
					() => {},
				);
			}
		}
		throw error;
	}
}
