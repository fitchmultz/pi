/**
 * Extension runner - executes extensions and manages their lifecycle.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { performance } from "node:perf_hooks";
import type { AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import {
	type Api,
	getCurrentSystemMessage,
	getProviderSummaryStandIn,
	type MediaContent,
	type MessageOrigin,
	type Model,
	type Provider,
	type ProviderHeaders,
} from "@earendil-works/pi-ai";
import { isMessageOrigin } from "@earendil-works/pi-ai/utils/message-origin";
import type { Component, KeyId, MarkdownOptions } from "@earendil-works/pi-tui";
import type { BackgroundWork, BackgroundWorkEvent, BackgroundWorkEventResult } from "../background-work.ts";
import type { CacheWarmingAction } from "../cache-warmer.ts";
import type { ResourceDiagnostic } from "../diagnostics.ts";
import type { KeybindingsConfig } from "../keybindings.ts";
import type { ModelRegistry } from "../model-registry.ts";
import type { ScopedModel } from "../model-resolver.ts";
import { eventAttachments, promptAttachments, replacePromptImages } from "../prompt-attachments.ts";
import type { SessionManager } from "../session-manager.ts";
import { parseSessionUsage, type SessionUsageEvent, type SessionUsageSource } from "../session-usage.ts";
import { getToolExposureSetting, type Settings } from "../settings-manager.ts";
import {
	type BuildSystemPromptOptions,
	buildSystemPrompt,
	type NormalizedBuildSystemPromptOptions,
	normalizeBuildSystemPromptOptions,
} from "../system-prompt.ts";
import { type Theme, theme } from "../theme/theme.ts";
import { allowsModelCaller, allowsToolCaller } from "../tool-callers.ts";
import { copyToolVisibility } from "../tool-visibility-usage.ts";
import type { VirtualModelDefinition } from "../virtual-models.ts";
import type { WorkingSessionReadiness, WorkingSessionSaveEvent } from "../working-session.ts";
import { registeredFlags } from "./flags.ts";
import { extensionMessageOrigin, getStreamFilter, isContextProjection } from "./loader.ts";
import { settledHandler } from "./settled-handler.ts";
import type {
	AgentBeforeSettleEvent,
	BackgroundToolResult,
	BeforeAgentStartCustomEvent,
	BeforeAgentStartEvent,
	BeforeAgentStartEventResult,
	BeforeAgentStartUserEvent,
	BeforeProviderHeadersEvent,
	BeforeProviderRequestEvent,
	BoundaryContextPreview,
	BoundaryResult,
	CacheWarmingDecisionEvent,
	CacheWarmingDecisionEventResult,
	CompactOptions,
	ContextEvent,
	ContextEventResult,
	ContextUsage,
	ContextWithSystemEvent,
	EntryRenderer,
	ExecuteToolOptions,
	Extension,
	ExtensionActions,
	ExtensionCommandContext,
	ExtensionCommandContextActions,
	ExtensionContext,
	ExtensionContextActions,
	ExtensionError,
	ExtensionEvent,
	ExtensionFlag,
	ExtensionMode,
	ExtensionRuntime,
	ExtensionShortcut,
	ExtensionToolContext,
	ExtensionUIContext,
	InputEvent,
	InputEventResult,
	InputSource,
	LoadExtensionsResult,
	ManagedHost,
	MarkdownTransformer,
	MessageEndEvent,
	MessageEndEventResult,
	MessageRenderer,
	ProjectTrustContext,
	ProjectTrustEvent,
	ProjectTrustEventResult,
	ProviderConfig,
	RegisteredCommand,
	RegisteredTool,
	ReplacedSessionContext,
	ResolvedCommand,
	ResourcesDiscoverEvent,
	ResourcesDiscoverResult,
	SessionBeforeCompactResult,
	SessionBeforeForkResult,
	SessionBeforeSwitchResult,
	SessionBeforeTreeResult,
	SessionBoundaryDraft,
	SessionShutdownEvent,
	ToolCallEvent,
	ToolCallEventResult,
	ToolRenderers,
	ToolResultEvent,
	ToolResultEventResult,
	TurnEndEvent,
	UIPromptKind,
	UserBashEvent,
	UserBashEventResult,
} from "./types.ts";

// Extension shortcuts compete with canonical keybinding ids from keybindings.json.
// Only editor-global shortcuts are reserved here. Picker-specific bindings are not.
const RESERVED_KEYBINDINGS_FOR_EXTENSION_CONFLICTS = [
	"app.interrupt",
	"app.clear",
	"app.exit",
	"app.suspend",
	"app.thinking.cycle",
	"app.model.cycleForward",
	"app.model.cycleBackward",
	"app.model.select",
	"app.tools.expand",
	"app.thinking.toggle",
	"app.editor.external",
	"app.message.copy",
	"app.message.followUp",
	"tui.input.submit",
	"tui.select.confirm",
	"tui.select.cancel",
	"tui.input.copy",
	"tui.editor.deleteToLineEnd",
] as const;

type BuiltInKeyBindings = Partial<Record<KeyId, { keybinding: string; restrictOverride: boolean }>>;

const buildBuiltinKeybindings = (resolvedKeybindings: KeybindingsConfig): BuiltInKeyBindings => {
	const builtinKeybindings = {} as BuiltInKeyBindings;
	for (const [keybinding, keys] of Object.entries(resolvedKeybindings)) {
		if (keys === undefined) continue;
		const keyList = Array.isArray(keys) ? keys : [keys];
		const restrictOverride = (RESERVED_KEYBINDINGS_FOR_EXTENSION_CONFLICTS as readonly string[]).includes(keybinding);
		for (const key of keyList) {
			const normalizedKey = key.toLowerCase() as KeyId;
			// If multiple actions bind the same key, the reserved action wins so extensions
			// remain blocked by reserved shortcuts regardless of iteration order.
			const existing = builtinKeybindings[normalizedKey];
			if (existing?.restrictOverride && !restrictOverride) continue;
			builtinKeybindings[normalizedKey] = {
				keybinding,
				restrictOverride,
			};
		}
	}
	return builtinKeybindings;
};

function isUserBashEventResult(value: unknown): value is UserBashEventResult {
	if (typeof value !== "object" || value === null) return false;
	const candidate = value as Record<string, unknown>;
	const hasOperations = candidate.operations !== undefined;
	const hasResult = candidate.result !== undefined;
	if (hasOperations === hasResult) return false;

	if (hasOperations) {
		const operations = candidate.operations;
		if (typeof operations !== "object" || operations === null) return false;
		return typeof (operations as Record<string, unknown>).exec === "function";
	}

	const result = candidate.result;
	if (typeof result !== "object" || result === null) return false;
	const resultRecord = result as Record<string, unknown>;
	return (
		typeof resultRecord.output === "string" &&
		"exitCode" in resultRecord &&
		(resultRecord.exitCode === undefined || typeof resultRecord.exitCode === "number") &&
		typeof resultRecord.cancelled === "boolean" &&
		typeof resultRecord.truncated === "boolean" &&
		(resultRecord.fullOutputPath === undefined || typeof resultRecord.fullOutputPath === "string") &&
		(resultRecord.fullOutputError === undefined || typeof resultRecord.fullOutputError === "string")
	);
}

/** The message that starts a run: the before_agent_start event without its prompt fields. */
export type BeforeAgentStartTrigger =
	| Pick<BeforeAgentStartUserEvent, "messageType" | "prompt" | "images" | "attachments" | "origin">
	| Pick<BeforeAgentStartCustomEvent, "messageType" | "message">;

/** Combined result from all before_agent_start handlers. */
interface BeforeAgentStartCombinedResult {
	messages: NonNullable<BeforeAgentStartEventResult["message"]>[];
	systemPromptOptions: NormalizedBuildSystemPromptOptions;
	contextFilesReplaced: boolean;
}

/**
 * Events handled by the generic emit() method.
 * Events with dedicated emitXxx() methods are excluded for stronger type safety.
 */
type RunnerEmitEvent = Exclude<
	ExtensionEvent,
	| ToolCallEvent
	| BackgroundWorkEvent
	| SessionUsageEvent
	| ProjectTrustEvent
	| ToolResultEvent
	| UserBashEvent
	| ContextEvent
	| ContextWithSystemEvent
	| CacheWarmingDecisionEvent
	| BeforeProviderRequestEvent
	| BeforeProviderHeadersEvent
	| BeforeAgentStartEvent
	| MessageEndEvent
	| ResourcesDiscoverEvent
	| InputEvent
	| TurnEndEvent
	| AgentBeforeSettleEvent
>;

type SessionBeforeEvent = Extract<
	RunnerEmitEvent,
	{ type: "session_before_switch" | "session_before_fork" | "session_before_compact" | "session_before_tree" }
>;

type SessionBeforeEventResult =
	| SessionBeforeSwitchResult
	| SessionBeforeForkResult
	| SessionBeforeCompactResult
	| SessionBeforeTreeResult;

type RunnerEmitResult<TEvent extends RunnerEmitEvent> = TEvent extends { type: "session_before_switch" }
	? SessionBeforeSwitchResult | undefined
	: TEvent extends { type: "session_before_fork" }
		? SessionBeforeForkResult | undefined
		: TEvent extends { type: "session_before_compact" }
			? SessionBeforeCompactResult | undefined
			: TEvent extends { type: "session_before_tree" }
				? SessionBeforeTreeResult | undefined
				: undefined;

export type ExtensionErrorListener = (error: ExtensionError) => void;

const slowWarnings = new WeakMap<Extension, Set<string>>();

function warnSlowCall(
	extension: Extension,
	kind: string,
	elapsed: number,
	budget: number,
	report: ExtensionErrorListener,
): void {
	if (elapsed <= budget) return;
	const warned = slowWarnings.get(extension) ?? new Set<string>();
	if (warned.has(kind)) return;
	warned.add(kind);
	slowWarnings.set(extension, warned);
	try {
		report({
			extensionPath: extension.path,
			event: kind,
			error: `Non-fatal performance warning: ${kind} blocked the event loop for ${elapsed.toFixed(1)} ms (budget ${budget} ms). Awaited work is not counted; nothing was cancelled. Further warnings for this extension and kind are suppressed until reload.`,
		});
	} catch {
		// Diagnostic listeners must not change handler or render results.
	}
}

// ponytail: time only the initial synchronous invocation; profile work after the first await separately.
function invokeHandler(
	extension: Extension,
	handler: (...args: unknown[]) => Promise<unknown>,
	event: ExtensionEvent,
	ctx: ExtensionContext | ProjectTrustContext,
	report: ExtensionErrorListener,
): Promise<unknown> {
	if (process.env.PI_EXTENSION_PERFORMANCE !== "1") return handler(event, ctx);
	const started = performance.now();
	try {
		return handler(event, ctx);
	} finally {
		warnSlowCall(extension, event.type, performance.now() - started, 100, report);
	}
}

/**
 * Reports a footer render that blocks the event loop. Only `render` is replaced: every other member
 * is the component's own, and its methods still run on the component.
 */
function timeFooterRender<T extends Component>(component: T, extension: Extension, report: ExtensionErrorListener): T {
	const render = (width: number): readonly string[] => {
		const started = performance.now();
		try {
			return component.render(width);
		} finally {
			warnSlowCall(extension, "footer", performance.now() - started, 16, report);
		}
	};
	return new Proxy(component, {
		get(target, key) {
			if (key === "render") return render;
			const member: unknown = Reflect.get(target, key);
			return typeof member === "function" ? member.bind(target) : member;
		},
	});
}

type BoundaryBaseEvent =
	| Omit<TurnEndEvent, "entries" | "continue" | "context">
	| Omit<AgentBeforeSettleEvent, "entries" | "continue" | "context">;

interface BoundaryDispatchResult {
	entries: SessionBoundaryDraft[];
	continue: boolean;
	context: BoundaryContextPreview;
	valid: boolean;
}

export type NewSessionHandler = (options?: {
	parentSession?: string;
	setup?: (sessionManager: SessionManager) => Promise<void>;
	withSession?: (ctx: ReplacedSessionContext) => Promise<void>;
}) => Promise<{ cancelled: boolean }>;

export type ForkHandler = (
	entryId: string,
	options?: { position?: "before" | "at"; withSession?: (ctx: ReplacedSessionContext) => Promise<void> },
) => Promise<{ cancelled: boolean }>;

export type NavigateTreeHandler = (
	targetId: string,
	options?: { summarize?: boolean; customInstructions?: string; replaceInstructions?: boolean; label?: string },
) => Promise<{ cancelled: boolean }>;

export type SwitchSessionHandler = (
	sessionPath: string,
	options?: { withSession?: (ctx: ReplacedSessionContext) => Promise<void> },
) => Promise<{ cancelled: boolean }>;

export type ReloadHandler = () => Promise<void>;

export type ShutdownHandler = () => void;

/**
 * Helper function to emit session_shutdown event to extensions.
 * Returns true if the event was emitted, false if there were no handlers.
 */
export async function emitSessionShutdownEvent(
	extensionRunner: ExtensionRunner,
	event: SessionShutdownEvent,
): Promise<boolean> {
	if (extensionRunner.hasHandlers("session_shutdown")) {
		await extensionRunner.emit(event);
		return true;
	}
	return false;
}

const EARLY_BASE_TOOL_WRAPPER_EVENTS: ReadonlySet<ExtensionEvent["type"]> = new Set([
	"session_start",
	"session_tree",
	"before_agent_start",
	"turn_start",
	"tool_call",
]);

const STEERING_PROJECTION_EVENTS: readonly ExtensionEvent["type"][] = [
	"message_end",
	"context",
	"context_with_system",
	"before_provider_request",
];

function snapshotEventHandlers(extensions: Extension[], event: ExtensionEvent["type"]) {
	const ordered = EARLY_BASE_TOOL_WRAPPER_EVENTS.has(event)
		? [
				...extensions.filter((ext) => ext.wrapBaseToolDefinition !== undefined),
				...extensions.filter((ext) => ext.wrapBaseToolDefinition === undefined),
			]
		: extensions;
	return ordered.map((ext) => ({ ext, handlers: ext.handlers.get(event)?.slice() ?? [] }));
}

function sameMessages(left: AgentMessage[], right: AgentMessage[]): boolean {
	return left.length === right.length && left.every((message, index) => message === right[index]);
}

/**
 * Re-attach the prompt and tool state after a `context` handler. Handlers only see the
 * conversation; the system messages belong to Pi. An unchanged conversation keeps every
 * system message in place, so models with mid-conversation support keep their cached
 * prefix. A changed one gets the replayed prompt sections and tool declarations as one
 * leading system message, so pruning, windowing, or slicing from a compaction summary
 * cannot drop them.
 */
function restoreSystemMessages(
	current: AgentMessage[],
	visible: AgentMessage[],
	returned: AgentMessage[],
): AgentMessage[] {
	if (sameMessages(returned, visible)) return current;
	const head = getCurrentSystemMessage(current);
	if (!head) return returned;
	// The rebuilt head is not the one a summary block was written under: its text stands in.
	const standIn = getProviderSummaryStandIn(current);
	return standIn ? [head, standIn, ...returned] : [head, ...returned];
}

export async function emitProjectTrustEvent(
	extensionsResult: LoadExtensionsResult,
	event: ProjectTrustEvent,
	ctx: ProjectTrustContext,
): Promise<{ result?: ProjectTrustEventResult; errors: ExtensionError[] }> {
	const errors: ExtensionError[] = [];
	for (const { ext, handlers } of snapshotEventHandlers(extensionsResult.extensions, "project_trust")) {
		// A single extension may register multiple handlers for the same event.
		// The first project_trust handler that returns yes/no wins; undecided falls through.
		for (const handler of handlers) {
			try {
				const handlerResult = (await invokeHandler(ext, handler, event, ctx, (error) =>
					errors.push(error),
				)) as ProjectTrustEventResult;
				if (handlerResult.trusted === "undecided") {
					continue;
				}
				return { result: handlerResult, errors };
			} catch (error) {
				errors.push({
					extensionPath: ext.path,
					event: event.type,
					error: error instanceof Error ? error.message : String(error),
					stack: error instanceof Error ? error.stack : undefined,
				});
			}
		}
	}
	return { errors };
}

const noOpUIContext: ExtensionUIContext = {
	select: async () => undefined,
	confirm: async () => false,
	input: async () => undefined,
	notify: () => {},
	onTerminalInput: () => () => {},
	setStatus: () => {},
	setWorkingMessage: () => {},
	setWorkingVisible: () => {},
	setWorkingIndicator: () => {},
	setHiddenThinkingLabel: () => {},
	setWidget: () => {},
	setFooter: () => {},
	setHeader: () => {},
	setTitle: () => {},
	custom: async () => undefined as never,
	pasteToEditor: () => {},
	setEditorText: () => {},
	getEditorText: () => "",
	editor: async () => undefined,
	addAutocompleteProvider: () => {},
	setEditorComponent: () => {},
	getEditorComponent: () => undefined,
	get theme() {
		return theme;
	},
	getAllThemes: () => [],
	getTheme: () => undefined,
	setTheme: (_theme: string | Theme) => ({ success: false, error: "UI not available" }),
	getToolsExpanded: () => false,
	setToolsExpanded: () => {},
};

export class ExtensionRunner {
	private readonly extensionUIContexts = new WeakMap<ExtensionUIContext, Map<Extension, ExtensionUIContext>>();
	private readonly handlerCounts = new Map<string, number>();
	// A missing filter means at least one subscription receives every value.
	private readonly streamFilters = new Map<string, Set<string>>();
	private extensions: Extension[];
	private runtime: ExtensionRuntime;
	private uiContext: ExtensionUIContext;
	private mode: ExtensionMode = "print";
	private managedHost: ManagedHost | undefined;
	private cwd: string;
	private readonly agentDir: string;
	private sessionManager: SessionManager;
	private modelRegistry: ModelRegistry;
	private errorListeners: Set<ExtensionErrorListener> = new Set();
	private persistentSession: ExtensionContextActions["persistentSession"];
	private getModel: () => Model<any> | undefined = () => undefined;
	private getScopedModels: () => readonly ScopedModel[] = () => [];
	private getPendingTools: () => readonly string[] = () => [];
	private getPendingMcpTools: () => readonly string[] = () => [];
	private isIdleFn: () => boolean = () => true;
	private isProjectTrustedFn: () => boolean = () => true;
	private getSignalFn: () => AbortSignal | undefined = () => undefined;
	private waitForIdleFn: () => Promise<void> = async () => {};
	private abortFn: () => void = () => {};
	private hasPendingMessagesFn: () => boolean = () => false;
	private getContextModelFn: () => Model<Api> | undefined = () => undefined;
	private getContextUsageFn: () => ContextUsage | undefined = () => undefined;
	private compactFn: (options?: CompactOptions) => void = () => {};
	private getSystemPromptFn: () => string = () => "";
	private getExecutionCwdFn: () => string = () => this.cwd;
	private getSystemPromptOptionsFn: () => BuildSystemPromptOptions = () =>
		normalizeBuildSystemPromptOptions({ cwd: this.cwd });
	private getEffectiveSystemPromptOptionsFn: ExtensionContextActions["getEffectiveSystemPromptOptions"];
	private getBackgroundWorkFn: ExtensionContextActions["getBackgroundWork"];
	private readonly backgroundWorkQuery = new AsyncLocalStorage<true>();
	private getContextFilesForDirectoryFn: ExtensionContextActions["getContextFilesForDirectory"];
	private executeToolFn: ExtensionContextActions["executeTool"];
	private runInBackgroundFn: ExtensionContextActions["runInBackground"];
	private getCallableToolsFn: () => readonly AgentTool[] = () => [];
	/** Registered MCP servers already reported as unhandled. */
	private readonly reportedMcpServers = new Set<string>();
	/**
	 * Check the startup `toolExposure` setting as tools register, until we warn or the user
	 * deactivates discovery. Unset, registering a tool costs nothing more.
	 */
	private watchedToolExposure?: {
		setting: NonNullable<Settings["toolExposure"]>;
		sawDiscovery: boolean;
		pending: boolean;
	};
	private newSessionHandler: NewSessionHandler = async () => ({ cancelled: false });
	private forkHandler: ForkHandler = async () => ({ cancelled: false });
	private navigateTreeHandler: NavigateTreeHandler = async () => ({ cancelled: false });
	private switchSessionHandler: SwitchSessionHandler = async () => ({ cancelled: false });
	private reloadHandler: ReloadHandler = async () => {};
	private shutdownHandler: ShutdownHandler = () => {};
	private tryShutdownIfIdle?: () => boolean;
	private shortcutDiagnostics: ResourceDiagnostic[] = [];
	private commandDiagnostics: ResourceDiagnostic[] = [];
	private staleMessage: string | undefined;
	private uiPromptDepth = 0;
	private readonly uiLifetime = new AbortController();
	private uiReloadReason?: DOMException;
	private pendingReload?: Promise<void>;
	private dispatchedUIPrompt: { kind: UIPromptKind; title?: string } | undefined;

	constructor(
		extensions: Extension[],
		runtime: ExtensionRuntime,
		cwd: string,
		sessionManager: SessionManager,
		modelRegistry: ModelRegistry,
		agentDir = sessionManager.getAgentDir(),
	) {
		this.extensions = extensions;
		this.runtime = runtime;
		for (const ext of extensions) {
			for (const [eventType, handlers] of ext.handlers) {
				if (handlers.length > 0) {
					this.handlerCounts.set(eventType, (this.handlerCounts.get(eventType) ?? 0) + handlers.length);
				}
			}
		}
		this.updateStreamFilter("message_update");
		this.updateStreamFilter("provider_stream_event");
		this.runtime.onHandlersChanged = (eventType, delta) => {
			const next = (this.handlerCounts.get(eventType) ?? 0) + delta;
			if (next > 0) this.handlerCounts.set(eventType, next);
			else this.handlerCounts.delete(eventType);
			if (eventType === "message_update" || eventType === "provider_stream_event")
				this.updateStreamFilter(eventType);
		};
		// A handler still running when its session is replaced must not report into the replacement's UI.
		this.runtime.reportError = (error) => {
			if (!this.staleMessage) this.emitError(error);
		};
		this.uiContext = noOpUIContext;
		this.cwd = cwd;
		this.agentDir = agentDir;
		this.sessionManager = sessionManager;
		this.modelRegistry = modelRegistry;
	}

	bindCore(
		actions: ExtensionActions,
		contextActions: ExtensionContextActions,
		providerActions?: {
			registerProvider?: (name: string, config: ProviderConfig) => void;
			registerNativeProvider?: (provider: Provider) => void;
			unregisterProvider?: (name: string) => void;
			registerVirtualModel?: (definition: VirtualModelDefinition) => void;
			unregisterVirtualModel?: (provider: string, id: string) => void;
		},
	): void {
		// Copy actions into the shared runtime (all extension APIs reference this)
		this.runtime.sendMessage = actions.sendMessage;
		this.runtime.sendUserMessage = actions.sendUserMessage;
		this.runtime.appendEntry = actions.appendEntry;
		this.runtime.appendUsage = actions.appendUsage;
		this.runtime.setSessionName = actions.setSessionName;
		this.runtime.getSessionName = actions.getSessionName;
		this.runtime.setLabel = actions.setLabel;
		this.runtime.getActiveTools = actions.getActiveTools;
		this.runtime.getAllTools = actions.getAllTools;
		this.runtime.getModelToolDeclarations = actions.getModelToolDeclarations;
		this.runtime.getToolRegistryVersion = actions.getToolRegistryVersion;
		this.runtime.getSettings = actions.getSettings;
		this.runtime.setActiveTools = actions.setActiveTools;
		this.runtime.refreshTools = (registeredToolName?: string) => {
			actions.refreshTools(registeredToolName);
			// A late MCP connection can register hundreds of tools. Check the settled batch once.
			const watch = this.watchedToolExposure;
			if (!watch || watch.pending) return;
			watch.pending = true;
			queueMicrotask(() => {
				if (this.watchedToolExposure !== watch) return;
				watch.pending = false;
				this.checkUnreachableTools();
			});
		};
		this.runtime.getCommands = actions.getCommands;
		this.runtime.setModel = actions.setModel;
		this.runtime.getThinkingLevel = actions.getThinkingLevel;
		this.runtime.setThinkingLevel = actions.setThinkingLevel;
		this.runtime.createContext = () => this.createContext();
		this.runtime.bindProviderAuthFallbacks((id, fallback) =>
			this.modelRegistry.registerProviderAuthFallback(id, fallback),
		);

		// Context actions (required)
		this.persistentSession = contextActions.persistentSession;
		this.getModel = contextActions.getModel;
		this.getScopedModels = contextActions.getScopedModels;
		this.getPendingTools = contextActions.getPendingTools ?? (() => []);
		this.getPendingMcpTools = contextActions.getPendingMcpTools ?? (() => []);
		this.isIdleFn = contextActions.isIdle;
		this.isProjectTrustedFn = contextActions.isProjectTrusted;
		this.getSignalFn = contextActions.getSignal;
		this.abortFn = contextActions.abort;
		this.hasPendingMessagesFn = contextActions.hasPendingMessages;
		this.getBackgroundWorkFn = contextActions.getBackgroundWork;
		this.shutdownHandler = contextActions.shutdown;
		this.getContextModelFn = contextActions.getContextModel ?? contextActions.getModel;
		this.getContextUsageFn = contextActions.getContextUsage;
		this.compactFn = contextActions.compact;
		this.getSystemPromptFn = contextActions.getSystemPrompt;
		this.getExecutionCwdFn = contextActions.getExecutionCwd ?? (() => this.cwd);
		this.getSystemPromptOptionsFn =
			contextActions.getSystemPromptOptions ?? (() => normalizeBuildSystemPromptOptions({ cwd: this.cwd }));
		this.getEffectiveSystemPromptOptionsFn = contextActions.getEffectiveSystemPromptOptions;
		this.getContextFilesForDirectoryFn = contextActions.getContextFilesForDirectory;
		this.executeToolFn = contextActions.executeTool;
		this.runInBackgroundFn = contextActions.runInBackground;
		this.getCallableToolsFn = contextActions.getCallableTools ?? (() => []);

		// Servers registered from now on reach the extension that connects them right away. Servers
		// registered during loading are read on session_start.
		this.runtime.mcpServers.setChangeListener(() => {
			void this.emit({ type: "mcp_servers_change", servers: this.runtime.mcpServers.list() });
			this.reportUnhandledMcpServers();
		});

		// Flush provider registrations queued during extension loading
		for (const { name, config, extensionPath } of this.runtime.pendingProviderRegistrations) {
			try {
				if (providerActions?.registerProvider) {
					providerActions.registerProvider(name, config);
				} else {
					this.modelRegistry.registerProvider(name, config);
				}
			} catch (err) {
				this.emitError({
					extensionPath,
					event: "register_provider",
					error: err instanceof Error ? err.message : String(err),
					stack: err instanceof Error ? err.stack : undefined,
				});
			}
		}
		this.runtime.pendingProviderRegistrations = [];
		for (const { provider, extensionPath } of this.runtime.pendingNativeProviderRegistrations) {
			try {
				if (providerActions?.registerNativeProvider) {
					providerActions.registerNativeProvider(provider);
				} else {
					this.modelRegistry.registerProvider(provider);
				}
			} catch (err) {
				this.emitError({
					extensionPath,
					event: "register_provider",
					error: err instanceof Error ? err.message : String(err),
					stack: err instanceof Error ? err.stack : undefined,
				});
			}
		}
		this.runtime.pendingNativeProviderRegistrations = [];
		const registerVirtualModel = (definition: VirtualModelDefinition) => {
			if (providerActions?.registerVirtualModel) providerActions.registerVirtualModel(definition);
			else this.modelRegistry.registerVirtualModel(definition);
		};
		for (const { definition, extensionPath } of this.runtime.pendingVirtualModelRegistrations) {
			try {
				registerVirtualModel(definition);
			} catch (err) {
				this.emitError({
					extensionPath,
					event: "register_virtual_model",
					error: err instanceof Error ? err.message : String(err),
					stack: err instanceof Error ? err.stack : undefined,
				});
			}
		}
		this.runtime.pendingVirtualModelRegistrations = [];

		// From this point on, provider registration/unregistration takes effect immediately
		// without requiring a /reload.
		this.runtime.registerProvider = (name, config) => {
			if (providerActions?.registerProvider) {
				providerActions.registerProvider(name, config);
				return;
			}
			this.modelRegistry.registerProvider(name, config);
		};
		this.runtime.registerNativeProvider = (provider) => {
			if (providerActions?.registerNativeProvider) {
				providerActions.registerNativeProvider(provider);
				return;
			}
			this.modelRegistry.registerProvider(provider);
		};
		this.runtime.unregisterProvider = (name) => {
			if (providerActions?.unregisterProvider) {
				providerActions.unregisterProvider(name);
				return;
			}
			this.modelRegistry.unregisterProvider(name);
		};
		this.runtime.registerVirtualModel = registerVirtualModel;
		this.runtime.unregisterVirtualModel = (provider, id) => {
			if (providerActions?.unregisterVirtualModel) providerActions.unregisterVirtualModel(provider, id);
			else this.modelRegistry.unregisterVirtualModel(provider, id);
		};
	}

	bindCommandContext(actions?: ExtensionCommandContextActions): void {
		if (actions) {
			this.waitForIdleFn = actions.waitForIdle;
			this.newSessionHandler = actions.newSession;
			this.forkHandler = actions.fork;
			this.navigateTreeHandler = actions.navigateTree;
			this.switchSessionHandler = actions.switchSession;
			this.reloadHandler = actions.reload;
			return;
		}

		this.waitForIdleFn = async () => {};
		this.newSessionHandler = async () => ({ cancelled: false });
		this.forkHandler = async () => ({ cancelled: false });
		this.navigateTreeHandler = async () => ({ cancelled: false });
		this.switchSessionHandler = async () => ({ cancelled: false });
		this.reloadHandler = async () => {};
	}

	setManagedHost(host: ManagedHost | undefined): void {
		this.managedHost = host;
	}

	setUIContext(
		uiContext?: ExtensionUIContext,
		mode: ExtensionMode = "print",
		tryShutdownIfIdle?: () => boolean,
	): void {
		this.uiContext = uiContext ? this.wrapUIPromptContext(uiContext) : noOpUIContext;
		this.mode = mode;
		this.tryShutdownIfIdle = tryShutdownIfIdle;
	}

	private wrapUIPromptContext(ui: ExtensionUIContext): ExtensionUIContext {
		const sessionId = ui.runSlashCommand && this.sessionManager.getSessionId();
		const wrapped: ExtensionUIContext = {
			...ui,
			select: (title, options, opts) => this.withUIPrompt("select", title, () => ui.select(title, options, opts)),
			confirm: (title, message, opts) => this.withUIPrompt("confirm", title, () => ui.confirm(title, message, opts)),
			input: (title, placeholder, opts) =>
				this.withUIPrompt("input", title, () => ui.input(title, placeholder, opts)),
			editor: (title, prefill) => this.withUIPrompt("editor", title, () => ui.editor(title, prefill)),
			custom: (factory, options) => this.withUIPrompt("custom", undefined, () => ui.custom(factory, options)),
		};
		return new Proxy(wrapped, {
			get: (target, property, receiver) => {
				const value: unknown = Reflect.get(target, property, receiver);
				if (typeof value !== "function") return value;
				const mutates = [
					"pasteToEditor",
					"setEditorText",
					"setEditorComponent",
					"addAutocompleteProvider",
					"onTerminalInput",
					"setTheme",
					"setToolsExpanded",
				].includes(String(property));
				return (...args: unknown[]) => {
					if (
						property === "runSlashCommand" &&
						(this.isRetiring || this.sessionManager.getSessionId() !== sessionId)
					) {
						return Promise.resolve({ kind: "rejected", detail: "Session is changing." });
					}
					// A dialog continuation may have captured ui or an individual method before replacement.
					this.assertActive();
					// Shutdown handlers can still read the outgoing UI, but cancelled prompts must not
					// repopulate the editor or install new widgets while the runner winds down.
					if (this.mode === "tui" && this.isRetiring && !String(property).startsWith("get")) {
						if (["custom", "confirm", "select", "input", "editor"].includes(String(property))) {
							this.cancelSettledDialog();
						}
						if (property === "custom") {
							// Only the extension can supply T. An ignored overlay must also be safe to cancel.
							const cancelled = Promise.reject(this.uiSignal.reason ?? this.uiReloadReason);
							void cancelled.catch(() => {});
							return cancelled;
						}
						return Reflect.apply(Reflect.get(noOpUIContext, property), noOpUIContext, args);
					}
					if (mutates) this.runtime.beforeMutation?.();
					return Reflect.apply(value, target, args);
				};
			},
		});
	}

	private withUIPrompt<T>(kind: UIPromptKind, title: string | undefined, run: () => Promise<T>): Promise<T> {
		this.runtime.beforeMutation?.();
		if (this.uiPromptDepth++ === 0) {
			queueMicrotask(async () => {
				const reload = this.pendingUIReload;
				if (reload) {
					// A prompt opened in the same tick is only visible to observers if reload fails.
					await reload;
					if (this.uiPromptDepth === 0) return;
				}
				if (this.uiSignal.aborted) return;
				const prompt = { kind, ...(title ? { title } : {}) };
				void this.emit({ type: "ui_prompt_start", reason: "ui_prompt", ...prompt });
				// A start handler can itself trigger reload. Notify every observer before closing.
				this.dispatchedUIPrompt = prompt;
				if (this.uiSignal.aborted) this.endUIPrompt();
			});
		}

		let pending: Promise<T> | undefined;
		const finish = () => {
			if (this.uiSignal.aborted) this.cancelSettledDialog();
			// Fire-and-forget overlays have no caller awaiting the teardown rejection.
			if (kind === "custom" && this.uiSignal.aborted) void pending?.catch(() => {});
			if (--this.uiPromptDepth === 0) queueMicrotask(() => this.endUIPrompt());
		};

		try {
			pending = (
				this.runtime.runWorkingSessionActivity ? this.runtime.runWorkingSessionActivity(run) : run()
			).finally(finish);
			return pending;
		} catch (err) {
			finish();
			throw err;
		}
	}

	private endUIPrompt(): void {
		const prompt = this.dispatchedUIPrompt;
		if (!prompt) return;
		this.dispatchedUIPrompt = undefined;
		void this.emit({ type: "ui_prompt_end", reason: "ui_prompt", ...prompt });
	}

	getUIContext(): ExtensionUIContext {
		return this.uiContext;
	}

	hasUI(): boolean {
		return this.uiContext !== noOpUIContext;
	}

	getExtensionPaths(): string[] {
		return this.extensions.map((e) => e.path);
	}

	/** Get all registered tools from all extensions (first registration per name wins). */
	getAllRegisteredTools(): RegisteredTool[] {
		const toolsByName = new Map<string, RegisteredTool>();
		for (const ext of this.extensions) {
			for (const tool of ext.tools.values()) {
				if (!toolsByName.has(tool.definition.name)) {
					toolsByName.set(tool.definition.name, tool);
				}
			}
		}
		return Array.from(toolsByName.values());
	}

	/** Get a registered tool (definition + sourceInfo) by name (first registration wins). */
	getRegisteredTool(toolName: string): RegisteredTool | undefined {
		for (const ext of this.extensions) {
			const tool = ext.tools.get(toolName);
			if (tool) {
				return tool;
			}
		}
		return undefined;
	}

	/** Get a tool definition by name. Returns undefined if not found. */
	getToolDefinition(toolName: string): RegisteredTool["definition"] | undefined {
		return this.getRegisteredTool(toolName)?.definition;
	}

	getFlags(): Map<string, ExtensionFlag> {
		return registeredFlags(this.extensions);
	}

	setFlagValue(name: string, value: boolean | string): void {
		this.runtime.flagValues.set(name, value);
	}

	getFlagValues(): Map<string, boolean | string> {
		return new Map(this.runtime.flagValues);
	}

	getShortcuts(resolvedKeybindings: KeybindingsConfig): Map<KeyId, ExtensionShortcut> {
		this.shortcutDiagnostics = [];
		const builtinKeybindings = buildBuiltinKeybindings(resolvedKeybindings);
		const extensionShortcuts = new Map<KeyId, ExtensionShortcut>();

		const addDiagnostic = (message: string, extensionPath: string) => {
			this.shortcutDiagnostics.push({ type: "warning", message, path: extensionPath });
			if (!this.hasUI()) {
				console.warn(message);
			}
		};

		for (const ext of this.extensions) {
			for (const [key, shortcut] of ext.shortcuts) {
				const normalizedKey = key.toLowerCase() as KeyId;

				const builtInKeybinding = builtinKeybindings[normalizedKey];
				if (builtInKeybinding?.restrictOverride === true) {
					addDiagnostic(
						`Extension shortcut '${key}' from ${shortcut.extensionPath} conflicts with built-in shortcut. Skipping.`,
						shortcut.extensionPath,
					);
					continue;
				}

				if (builtInKeybinding?.restrictOverride === false) {
					addDiagnostic(
						`Extension shortcut conflict: '${key}' is built-in shortcut for ${builtInKeybinding.keybinding} and ${shortcut.extensionPath}. Using ${shortcut.extensionPath}.`,
						shortcut.extensionPath,
					);
				}

				const existingExtensionShortcut = extensionShortcuts.get(normalizedKey);
				if (existingExtensionShortcut) {
					addDiagnostic(
						`Extension shortcut conflict: '${key}' registered by both ${existingExtensionShortcut.extensionPath} and ${shortcut.extensionPath}. Using ${shortcut.extensionPath}.`,
						shortcut.extensionPath,
					);
				}
				extensionShortcuts.set(normalizedKey, {
					...shortcut,
					handler: (ctx) => shortcut.handler(this.scopeContext(ctx, ext.path)),
				});
			}
		}
		return extensionShortcuts;
	}

	getShortcutDiagnostics(): ResourceDiagnostic[] {
		return this.shortcutDiagnostics;
	}

	invalidate(
		message = "This extension ctx is stale after session replacement or reload. Do not use a captured pi or command ctx after ctx.newSession(), ctx.fork(), ctx.switchSession(), or ctx.reload(). For newSession, fork, and switchSession, move post-replacement work into withSession and use the ctx passed to withSession. For reload, do not use the old ctx after await ctx.reload().",
	): void {
		if (!this.staleMessage) {
			if (!this.uiSignal.aborted) this.cancelPendingUI();
			this.staleMessage = message;
			this.runtime.invalidate(message);
		}
	}

	private assertActive(): void {
		if (this.staleMessage) {
			throw new Error(this.staleMessage);
		}
	}

	onError(listener: ExtensionErrorListener): () => void {
		this.errorListeners.add(listener);
		return () => this.errorListeners.delete(listener);
	}

	emitError(error: ExtensionError): void {
		for (const listener of this.errorListeners) {
			listener(error);
		}
	}

	/**
	 * Report registered MCP servers when no extension handles `mcp_servers_change`, which means
	 * nothing connects them (for example when another MCP extension replaced the built-in one).
	 */
	reportUnhandledMcpServers(): void {
		if (this.hasHandlers("mcp_servers_change")) return;
		for (const server of this.runtime.mcpServers.list()) {
			if (this.reportedMcpServers.has(server.name)) continue;
			this.reportedMcpServers.add(server.name);
			this.emitError({
				extensionPath: server.extensionPath,
				event: "register_mcp_server",
				error: `MCP server "${server.name}" is registered, but no loaded extension connects MCP servers; another extension may have replaced the built-in MCP support`,
			});
		}
	}

	/**
	 * Warn when the `toolExposure` setting leaves a tool without an active way to reach it. Call
	 * this after `session_start`, whose handlers can activate codemode and tool search. Warn at
	 * most once: now, or when an unreachable tool registers later.
	 */
	reportUnreachableTools(): void {
		const setting = this.runtime.getSettings().toolExposure;
		this.watchedToolExposure = setting === undefined ? undefined : { setting, sawDiscovery: false, pending: false };
		this.checkUnreachableTools();
	}

	private checkUnreachableTools(): void {
		const toolExposure = this.watchedToolExposure;
		if (toolExposure === undefined) return;
		const tools = this.runtime.getAllTools();
		const active = new Set(this.runtime.getActiveTools());
		// Only a tool of these names that declares `reachesTools` reaches other tools.
		const reaches = (name: string) =>
			active.has(name) && tools.some((tool) => tool.name === name && tool.reachesTools !== undefined);
		const hasCodemode = reaches("codemode");
		const hasToolSearch = reaches("tool_search");
		if (hasCodemode || hasToolSearch) {
			toolExposure.sawDiscovery = true;
		} else if (toolExposure.sawDiscovery) {
			// Turning off discovery later is the user's choice.
			this.watchedToolExposure = undefined;
			return;
		}
		const unreachable = tools.flatMap((tool) => {
			if (
				(tool.exposure !== "codemode" && tool.exposure !== "deferred") ||
				active.has(tool.name) ||
				getToolExposureSetting(toolExposure.setting, tool.name) !== tool.exposure
			) {
				return [];
			}
			const canPromote = allowsModelCaller(tool.callers, tool.exposure);
			const canCallFromTools = allowsToolCaller(tool.callers, tool.exposure, false);
			if ((hasCodemode && canCallFromTools) || (hasToolSearch && canPromote)) return [];
			if (canPromote) return [`${tool.name} requires tool_search`];
			if (canCallFromTools) return [`${tool.name} requires codemode`];
			return [`${tool.name} allows no callers`];
		});
		if (unreachable.length === 0) return;
		this.watchedToolExposure = undefined;
		this.uiContext.notify(
			hasCodemode || hasToolSearch
				? `Tools that the toolExposure setting makes codemode or deferred cannot be called: ${unreachable.join("; ")}.`
				: "Tools that the toolExposure setting makes codemode or deferred are only reachable from the codemode or tool_search tool, but neither is active; they cannot be called.",
			"warning",
		);
	}

	private updateStreamFilter(eventType: string): void {
		this.streamFilters.delete(eventType);
		if (!this.handlerCounts.has(eventType)) return;
		const values = new Set<string>();
		for (const extension of this.extensions) {
			const handlers = extension.handlers.get(eventType);
			if (!handlers) continue;
			for (const handler of handlers) {
				const filter = getStreamFilter(handler);
				if (!filter) return;
				for (const value of filter) values.add(value);
			}
		}
		this.streamFilters.set(eventType, values);
	}

	hasHandlers(eventType: string, streamValue?: string): boolean {
		return (
			this.handlerCounts.has(eventType) &&
			(streamValue === undefined || (this.streamFilters.get(eventType)?.has(streamValue) ?? true))
		);
	}

	/** Check current subscriptions: an extension may add or remove a hook during a response. */
	supportsLiveSteering(): boolean {
		for (const extension of this.extensions) {
			if (extension.supportsLiveSteering) continue;
			for (const event of STEERING_PROJECTION_EVENTS) {
				if (extension.handlers.get(event)?.length) return false;
			}
		}
		return true;
	}

	getMessageRenderer(customType: string): MessageRenderer | undefined {
		for (const ext of this.extensions) {
			const renderer = ext.messageRenderers.get(customType);
			if (renderer) {
				return renderer;
			}
		}
		return undefined;
	}

	/** Markdown transformers in extension load order; each one leaves Markdown of unregistered surfaces unchanged. */
	getMarkdownTransformers(): MarkdownTransformer[] {
		return this.extensions.flatMap((ext): MarkdownTransformer[] => {
			if (!ext.markdownTransformer) return [];
			const { transformer, messageTypes } = ext.markdownTransformer;
			return [
				(markdown, context) => (messageTypes.has(context.messageType) ? transformer(markdown, context) : markdown),
			];
		});
	}

	/** Capture registered decorators in extension load order. Markdown calls the factories after invalidation. */
	getMarkdownRenderDecorators(): MarkdownOptions["decorators"] {
		const factories = this.extensions.flatMap((ext) => ext.markdownRenderDecorator ?? []);
		if (factories.length === 0) return undefined;
		return () =>
			factories.flatMap((createDecorator) => {
				try {
					return [createDecorator(theme)];
				} catch {
					// Keep rendering the reply if a decorator could not be initialized.
					return [];
				}
			});
	}

	/** Renderers of calls to `toolName`: extension resolvers in load order, then `base`. */
	resolveToolRenderers(toolName: string, base: () => ToolRenderers | undefined): ToolRenderers | undefined {
		const resolvers = this.extensions.flatMap((ext) => ext.toolRenderers ?? []);
		const resolve = (index: number): ToolRenderers | undefined =>
			index < resolvers.length ? resolvers[index](toolName, () => resolve(index + 1)) : base();
		return resolve(0);
	}

	getEntryRenderer(customType: string): EntryRenderer | undefined {
		for (const ext of this.extensions) {
			const renderer = ext.entryRenderers?.get(customType);
			if (renderer) {
				return renderer;
			}
		}
		return undefined;
	}

	private resolveRegisteredCommands(): ResolvedCommand[] {
		const commands: RegisteredCommand[] = [];
		const counts = new Map<string, number>();

		for (const ext of this.extensions) {
			for (const command of ext.commands.values()) {
				commands.push(command);
				counts.set(command.name, (counts.get(command.name) ?? 0) + 1);
			}
		}

		const seen = new Map<string, number>();
		const takenInvocationNames = new Set<string>();

		return commands.map((command) => {
			const occurrence = (seen.get(command.name) ?? 0) + 1;
			seen.set(command.name, occurrence);

			let invocationName = (counts.get(command.name) ?? 0) > 1 ? `${command.name}:${occurrence}` : command.name;

			if (takenInvocationNames.has(invocationName)) {
				let suffix = occurrence;
				do {
					suffix++;
					invocationName = `${command.name}:${suffix}`;
				} while (takenInvocationNames.has(invocationName));
			}

			takenInvocationNames.add(invocationName);
			return {
				...command,
				invocationName,
			};
		});
	}

	getModelRegistry(): ModelRegistry {
		return this.modelRegistry;
	}

	getRegisteredCommands(): ResolvedCommand[] {
		this.commandDiagnostics = [];
		return this.resolveRegisteredCommands();
	}

	getCommandDiagnostics(): ResourceDiagnostic[] {
		return this.commandDiagnostics;
	}

	getCommand(name: string): ResolvedCommand | undefined {
		const command = this.resolveRegisteredCommands().find((command) => command.invocationName === name);
		return command
			? {
					...command,
					handler: (args, ctx) => command.handler(args, this.scopeContext(ctx, command.sourceInfo.path)),
				}
			: undefined;
	}

	/** Attribute custom footer rendering to the extension that installed it. */
	scopeContext<T extends ExtensionContext>(ctx: T, extensionPath: string): T {
		if (process.env.PI_EXTENSION_PERFORMANCE !== "1") return ctx;
		const extension = this.extensions.find((entry) => entry.path === extensionPath);
		if (!extension) return ctx;
		return new Proxy(ctx, {
			get: (target, key, receiver) =>
				key === "ui" ? this.footerTimingUI(ctx.ui, extension) : Reflect.get(target, key, receiver),
		});
	}

	/** The UI context one extension sees while diagnostics are on: its footers report their slow renders. */
	private footerTimingUI(base: ExtensionUIContext, extension: Extension): ExtensionUIContext {
		let wrappers = this.extensionUIContexts.get(base);
		if (!wrappers) {
			wrappers = new Map();
			this.extensionUIContexts.set(base, wrappers);
		}
		let ui = wrappers.get(extension);
		if (!ui) {
			const report: ExtensionErrorListener = (error) =>
				queueMicrotask(() => {
					try {
						this.emitError(error);
					} catch {
						// Rendering diagnostics remain non-fatal.
					}
				});
			ui = Object.create(base) as ExtensionUIContext;
			ui.setFooter = (factory) =>
				base.setFooter(factory ? (...args) => timeFooterRender(factory(...args), extension, report) : undefined);
			wrappers.set(extension, ui);
		}
		return ui;
	}

	private callHandler(
		extension: Extension,
		handler: (...args: unknown[]) => Promise<unknown>,
		event: ExtensionEvent,
		ctx: ExtensionContext,
		lifetime?: AbortSignal,
	): Promise<unknown> {
		const action = () => {
			const invoke = (current: ExtensionEvent) =>
				invokeHandler(extension, handler, current, this.scopeContext(ctx, extension.path), (error) =>
					this.emitError(error),
				);
			if (event.type !== "session_compact") return invoke(event);
			let register = event.beforeRequest;
			if (!register) return invoke(event);
			try {
				return invoke({
					...event,
					get pendingMessages() {
						return event.pendingMessages;
					},
					beforeRequest: (callback) =>
						register?.((request) => {
							try {
								void Promise.resolve(callback(request)).catch((error) => {
									this.reportHandlerError(extension, event, error);
								});
							} catch (error) {
								this.reportHandlerError(extension, event, error);
							}
						}),
				});
			} finally {
				// Only the synchronous invocation may register, even if this observer returns a promise.
				register = undefined;
			}
		};
		// Nested events (notably ui_prompt_start) have their own handlers, not
		// permission to send on behalf of the settled handler that emitted them.
		const invoke =
			event.type !== "agent_settled" && settledHandler.getStore() ? () => settledHandler.exit(action) : action;
		return this.runtime.runWorkingSessionActivity
			? this.runtime.runWorkingSessionActivity(invoke, lifetime)
			: invoke();
	}

	private cancelSettledDialog(): void {
		const scope = settledHandler.getStore();
		if (scope?.runner === this) scope.runner = undefined;
	}

	get isDrainingSettledHandler(): boolean {
		return !this.staleMessage && this.pendingReload !== undefined && settledHandler.getStore()?.runner === this;
	}

	get hasPendingUI(): boolean {
		return this.uiPromptDepth > 0 && !this.uiSignal.aborted;
	}

	/** Dialogs belong to this runner, even when a reload keeps the same session. */
	get uiSignal(): AbortSignal {
		return this.uiLifetime.signal;
	}

	/** A failed reload reopens admission. Once cancellation starts this runner never reopens. */
	get isRetiring(): boolean {
		return this.uiReloadReason !== undefined || this.uiSignal.aborted;
	}

	/** Pending UI can resume on load failure; the reload caller reports the error. */
	get pendingUIReload(): Promise<void> | undefined {
		return this.pendingReload?.catch(() => {});
	}

	/** Guard UI preparation without cancelling live dialogs until the replacement is ready. */
	async beginUIReload(start: () => Promise<void>): Promise<void> {
		this.uiReloadReason = new DOMException("UI is reloading", "AbortError");
		try {
			this.pendingReload = settledHandler.exit(start);
			await this.pendingReload;
		} finally {
			this.pendingReload = undefined;
			this.uiReloadReason = undefined;
		}
	}

	/** Release prompt waiters before teardown waits for work that might itself be awaiting input. */
	cancelPendingUI(): void {
		if (this.uiSignal.aborted) return;
		this.watchedToolExposure = undefined;
		this.uiLifetime.abort(this.uiReloadReason);
		this.endUIPrompt();
	}

	/** Save errors propagate. Every handler receives its own revocable persistence writer. */
	async emitWorkingSessionSave(event: WorkingSessionSaveEvent): Promise<string[]> {
		if (!this.hasHandlers(event.type)) return [];
		const blockers: string[] = [];
		for (const { ext, handlers } of snapshotEventHandlers(this.extensions, event.type)) {
			for (const handler of handlers) {
				let active = true;
				try {
					const result = (await invokeHandler(
						ext,
						handler,
						{
							...event,
							appendEntry: (customType: string, data?: unknown) => {
								if (!active) throw new Error("Working session save writer expired");
								event.appendEntry(customType, data);
							},
						},
						this.scopeContext(this.createContext(), ext.path),
						(error) => this.emitError(error),
					)) as WorkingSessionReadiness | undefined;
					blockers.push(...(result?.blockers ?? []));
				} finally {
					active = false;
				}
			}
		}
		return blockers;
	}

	/**
	 * The work each extension reports. A handler that throws is reported and contributes nothing.
	 * Handlers run outside the working-session gate: asking must not invalidate a save or count as activity.
	 */
	async emitBackgroundWork(): Promise<BackgroundWork[]> {
		if (this.backgroundWorkQuery.getStore() || !this.hasHandlers("background_work")) return [];
		return this.backgroundWorkQuery.run(true, async () => {
			const event: BackgroundWorkEvent = { type: "background_work" };
			const work: BackgroundWork[] = [];
			for (const { ext, handlers } of snapshotEventHandlers(this.extensions, event.type)) {
				for (const handler of handlers) {
					try {
						const result = (await invokeHandler(
							ext,
							handler,
							event,
							this.scopeContext(this.createContext(), ext.path),
							(error) => this.emitError(error),
						)) as BackgroundWorkEventResult | undefined;
						if (result) work.push(...result.work);
					} catch (err) {
						this.emitError({
							extensionPath: ext.path,
							event: event.type,
							error: err instanceof Error ? err.message : String(err),
							stack: err instanceof Error ? err.stack : undefined,
						});
					}
				}
			}
			return work;
		});
	}

	/** A read-only query outside the working-session gate, like background_work. */
	async emitSessionUsage(): Promise<{ sources: SessionUsageSource[]; errors: string[] }> {
		const event: SessionUsageEvent = { type: "session_usage" };
		const sources: SessionUsageSource[] = [];
		const errors: string[] = [];
		const sessionId = this.sessionManager.getSessionId();
		const sessionFile = this.sessionManager.getSessionFile();
		const changed = () =>
			this.sessionManager.getSessionId() !== sessionId || this.sessionManager.getSessionFile() !== sessionFile;
		const interrupted = (path: string) => ({
			sources,
			errors: [...errors, `${path}: session changed before usage could be collected.`],
		});
		for (const { ext, handlers } of snapshotEventHandlers(this.extensions, event.type)) {
			for (const handler of handlers) {
				// A pending export still needs the original answers, never contributions from the replacement session.
				if (changed()) return interrupted(ext.path);
				try {
					const result: unknown = await invokeHandler(
						ext,
						handler,
						event,
						this.scopeContext(this.createContext(), ext.path),
						(error) => this.emitError(error),
					);
					if (changed()) return interrupted(ext.path);
					sources.push(...parseSessionUsage(result));
				} catch (err) {
					const error = err instanceof Error ? err.message : String(err);
					errors.push(`${ext.path}: ${error}`);
					this.emitError({
						extensionPath: ext.path,
						event: event.type,
						error,
						stack: err instanceof Error ? err.stack : undefined,
					});
				}
			}
		}
		return { sources, errors };
	}

	async emitShutdownStrict(event: SessionShutdownEvent): Promise<void> {
		if (!this.hasHandlers(event.type)) return;
		for (const { ext, handlers } of snapshotEventHandlers(this.extensions, event.type)) {
			for (const handler of handlers) await this.callHandler(ext, handler, event, this.createContext());
		}
	}

	/**
	 * Request a graceful shutdown. Called by extension tools and event handlers.
	 * The actual shutdown behavior is provided by the mode via bindExtensions().
	 */
	shutdown(): void {
		this.shutdownHandler();
	}

	getActiveTools(): string[] {
		this.assertActive();
		return this.runtime.getActiveTools();
	}

	/**
	 * Create an ExtensionContext for use in event handlers and tool execution.
	 * All context factories return the portable interfaces so cross-host tests can mock
	 * them with those same types under `exactOptionalPropertyTypes`.
	 * Context values are resolved at call time, so changes via bindCore/bindUI are reflected.
	 * `signal` overrides `ctx.signal` for work that belongs to a call other than the current run.
	 */
	createContext(signal?: AbortSignal, requestModel?: Model<Api>): ExtensionContext {
		const runner = this;
		const getModel = this.getModel;
		const getScopedModels = this.getScopedModels;
		const getBackgroundWork = this.getBackgroundWorkFn;
		const sessionId = this.tryShutdownIfIdle ? this.sessionManager.getSessionId() : undefined;
		return {
			get ui() {
				runner.assertActive();
				return runner.uiContext;
			},
			get mode() {
				runner.assertActive();
				return runner.mode;
			},
			get managedHost() {
				runner.assertActive();
				return runner.managedHost;
			},
			get hasUI() {
				runner.assertActive();
				return runner.hasUI();
			},
			get cwd() {
				runner.assertActive();
				return runner.cwd;
			},
			get agentDir() {
				runner.assertActive();
				return runner.agentDir;
			},
			get executionCwd() {
				runner.assertActive();
				return runner.getExecutionCwdFn();
			},
			get sessionManager() {
				runner.assertActive();
				return runner.sessionManager;
			},
			get modelRegistry() {
				runner.assertActive();
				return runner.modelRegistry;
			},
			get model() {
				runner.assertActive();
				return requestModel ?? getModel();
			},
			get scopedModels() {
				runner.assertActive();
				return getScopedModels();
			},
			get persistent() {
				runner.assertActive();
				return runner.persistentSession?.persistent ?? false;
			},
			get persistentProtocol() {
				runner.assertActive();
				return runner.persistentSession?.persistentProtocol ?? "responses";
			},
			get thinkingLevel() {
				runner.assertActive();
				return runner.runtime.getThinkingLevel();
			},
			isIdle: () => {
				runner.assertActive();
				return runner.isIdleFn();
			},
			isProjectTrusted: () => {
				runner.assertActive();
				return runner.isProjectTrustedFn();
			},
			get signal() {
				runner.assertActive();
				return signal ?? runner.getSignalFn();
			},
			abort: () => {
				runner.assertActive();
				runner.abortFn();
			},
			hasPendingMessages: () => {
				runner.assertActive();
				return runner.hasPendingMessagesFn();
			},
			getBackgroundWork: getBackgroundWork
				? () => {
						runner.assertActive();
						return getBackgroundWork();
					}
				: undefined,
			getPendingTools: () => {
				runner.assertActive();
				return runner.getPendingTools();
			},
			getPendingMcpTools: () => {
				runner.assertActive();
				return runner.getPendingMcpTools();
			},
			shutdown: () => {
				runner.assertActive();
				runner.shutdownHandler();
			},
			tryShutdownIfIdle: this.tryShutdownIfIdle
				? () =>
						!runner.staleMessage &&
						runner.sessionManager.getSessionId() === sessionId &&
						runner.tryShutdownIfIdle?.() === true
				: undefined,
			getContextModel: () => {
				runner.assertActive();
				return runner.getContextModelFn();
			},
			getContextUsage: () => {
				runner.assertActive();
				return runner.getContextUsageFn();
			},
			compact: (options) => {
				runner.assertActive();
				runner.compactFn(options);
			},
			getSystemPrompt: () => {
				runner.assertActive();
				return runner.getSystemPromptFn();
			},
			getEffectiveSystemPromptOptions: () => {
				runner.assertActive();
				return (
					runner.getEffectiveSystemPromptOptionsFn?.() ??
					normalizeBuildSystemPromptOptions(runner.getSystemPromptOptionsFn())
				);
			},
			getContextFilesForDirectory: this.contextFileReader(),
		};
	}

	private contextFileReader(
		prompt?: NormalizedBuildSystemPromptOptions,
	): ExtensionContext["getContextFilesForDirectory"] {
		const read = this.getContextFilesForDirectoryFn;
		if (!read) return undefined;
		return (directory) => {
			this.assertActive();
			return read(directory, prompt);
		};
	}

	/**
	 * Create the context for executing the tool call `toolCallId`: the extension context plus
	 * `tools`, `executeTool()`, and `runInBackground()`. `signal` is the default signal of nested calls.
	 */
	createToolContext(toolCallId: string, signal: AbortSignal | undefined): ExtensionToolContext {
		const runner = this;
		// createContext() returns a fresh object, so adding properties does not affect other contexts.
		return Object.defineProperties(this.createContext(signal) as ExtensionToolContext, {
			tools: {
				get() {
					runner.assertActive();
					return runner.getCallableToolsFn();
				},
			},
			executeTool: {
				value: async (name: string, args: unknown, options: ExecuteToolOptions = {}) => {
					runner.assertActive();
					if (!runner.executeToolFn) {
						return {
							toolCall: { type: "toolCall", id: `${toolCallId}/0`, name, arguments: {} },
							result: {
								content: [{ type: "text", text: "Nested tool calls are not available in this context" }],
								details: {},
							},
							isError: true,
						};
					}
					return runner.executeToolFn(toolCallId, name, args, { ...options, signal: options.signal ?? signal });
				},
			},
			runInBackground: {
				value: (customType: string, work: (signal: AbortSignal) => Promise<BackgroundToolResult<unknown>>) => {
					runner.assertActive();
					if (!runner.runInBackgroundFn) {
						throw new Error("Background tool runs are not available in this context");
					}
					return runner.runInBackgroundFn(toolCallId, customType, work);
				},
			},
		});
	}

	/** Handoff helpers belong to the runner that supplied them, even when reload reuses the session. */
	createReplacedSessionContext(
		actions: Pick<ReplacedSessionContext, "sendMessage" | "sendUserMessage">,
	): ReplacedSessionContext {
		const helpers: typeof actions = {
			sendMessage: async (message, options) => {
				this.assertActive();
				await actions.sendMessage(message, options);
			},
			sendUserMessage: async (content, options) => {
				this.assertActive();
				await actions.sendUserMessage(content, options);
			},
		};
		return Object.assign(this.createCommandContext(), helpers);
	}

	createCommandContext(): ExtensionCommandContext {
		// Use property descriptors instead of object spread so the guarded getters from
		// createContext() stay lazy. A spread would eagerly read them once and freeze the
		// old values into the returned object, bypassing stale-instance checks.
		const context = Object.defineProperties(
			{},
			Object.getOwnPropertyDescriptors(this.createContext()),
		) as ExtensionCommandContext;
		context.setPersistent = (enabled) => {
			this.assertActive();
			if (!this.persistentSession) throw new Error("Persistent mode unavailable");
			this.persistentSession.setPersistent(enabled);
		};
		context.queuePersistentDeadlineRenewal = () => {
			this.assertActive();
			if (!this.persistentSession) throw new Error("Persistent mode unavailable");
			this.persistentSession.queuePersistentDeadlineRenewal();
		};
		context.getSystemPromptOptions = () => {
			this.assertActive();
			return this.getSystemPromptOptionsFn();
		};
		context.waitForIdle = () => {
			this.assertActive();
			return this.waitForIdleFn();
		};
		context.newSession = (options) => {
			this.assertActive();
			return this.newSessionHandler(options);
		};
		context.fork = (entryId, options) => {
			this.assertActive();
			return this.forkHandler(entryId, options);
		};
		context.navigateTree = (targetId, options) => {
			this.assertActive();
			return this.navigateTreeHandler(targetId, options);
		};
		context.switchSession = (sessionPath, options) => {
			this.assertActive();
			return this.switchSessionHandler(sessionPath, options);
		};
		context.reload = () => {
			this.assertActive();
			return this.reloadHandler();
		};
		return context;
	}

	async emitBoundary(
		baseEvent: BoundaryBaseEvent,
		buildContext: (entries: SessionBoundaryDraft[]) => BoundaryContextPreview,
	): Promise<BoundaryDispatchResult> {
		const ctx = this.createContext();
		let entries: SessionBoundaryDraft[] = [];
		let shouldContinue = false;
		const lazyEmptyContext = () => {
			let context: BoundaryContextPreview | undefined;
			return () => {
				context ??= buildContext([]);
				return context;
			};
		};
		let getContext = lazyEmptyContext();
		let valid = true;

		for (const { ext, handlers } of snapshotEventHandlers(this.extensions, baseEvent.type)) {
			for (const handler of handlers) {
				const previousEntries = entries;
				const previousLength = entries.length;
				const preview = getContext;
				const event = {
					...baseEvent,
					entries,
					continue: shouldContinue,
					get context() {
						return preview();
					},
				} as TurnEndEvent | AgentBeforeSettleEvent;
				try {
					const handlerResult = (await this.callHandler(ext, handler, event, ctx)) as BoundaryResult | undefined;
					if (handlerResult?.entries !== undefined) entries = handlerResult.entries;
					if (handlerResult?.continue !== undefined) shouldContinue = handlerResult.continue;
				} catch (err) {
					this.emitError({
						extensionPath: ext.path,
						event: baseEvent.type,
						error: err instanceof Error ? err.message : String(err),
						stack: err instanceof Error ? err.stack : undefined,
					});
				}

				// ponytail: nonempty drafts remain eagerly validated because handlers can mutate
				// nested values in place. Revisit only with an immutable draft API.
				if (entries === previousEntries && previousLength === 0 && entries.length === 0) {
					getContext = lazyEmptyContext();
					continue;
				}
				try {
					entries = entries.map((entry) => {
						if (entry?.type !== "custom_message") return entry;
						if (entry.origin === undefined) return { ...entry, origin: extensionMessageOrigin(ext) };
						return isMessageOrigin(entry.origin) ? entry : { ...entry, origin: { kind: "unknown" } };
					});
					const context = buildContext(entries);
					getContext = () => context;
					valid = true;
				} catch (err) {
					valid = false;
					this.emitError({
						extensionPath: ext.path,
						event: baseEvent.type,
						error: `Invalid boundary entries: ${err instanceof Error ? err.message : String(err)}`,
						stack: err instanceof Error ? err.stack : undefined,
					});
				}
			}
		}

		return {
			entries: valid ? entries : [],
			continue: valid && shouldContinue,
			get context() {
				return getContext();
			},
			valid,
		};
	}

	private isSessionBeforeEvent(event: RunnerEmitEvent): event is SessionBeforeEvent {
		return (
			event.type === "session_before_switch" ||
			event.type === "session_before_fork" ||
			event.type === "session_before_compact" ||
			event.type === "session_before_tree"
		);
	}

	private reportHandlerError(ext: Extension, event: RunnerEmitEvent, err: unknown): void {
		if (this.uiSignal.aborted && err === this.uiSignal.reason) return;
		this.emitError({
			extensionPath: ext.path,
			event: event.type,
			error: err instanceof Error ? err.message : String(err),
			stack: err instanceof Error ? err.stack : undefined,
		});
	}

	async emit<TEvent extends RunnerEmitEvent>(
		event: TEvent,
		requestModel?: Model<Api>,
	): Promise<RunnerEmitResult<TEvent>> {
		const streamValue =
			event.type === "message_update"
				? event.assistantMessageEvent.type
				: event.type === "provider_stream_event"
					? event.provider
					: undefined;
		if (!this.hasHandlers(event.type, streamValue)) {
			return undefined as RunnerEmitResult<TEvent>;
		}
		const ctx = this.createContext(undefined, requestModel);
		const uiLifetime = event.type === "ui_prompt_start" || event.type === "ui_prompt_end" ? this.uiSignal : undefined;
		let result: SessionBeforeEventResult | undefined;

		for (const { ext, handlers } of snapshotEventHandlers(this.extensions, event.type)) {
			for (const handler of handlers) {
				if (streamValue !== undefined && getStreamFilter(handler)?.has(streamValue) === false) continue;
				if (event.type === "session_start" && this.uiSignal.aborted) {
					return result as RunnerEmitResult<TEvent>;
				}
				const scope: { runner?: ExtensionRunner } | undefined =
					event.type === "agent_settled" && !this.isRetiring ? { runner: this } : undefined;
				try {
					const pending = scope
						? settledHandler.run(scope, () => this.callHandler(ext, handler, event, ctx))
						: this.callHandler(ext, handler, event, ctx, uiLifetime);
					if (uiLifetime) {
						// Waiting on one observer could deliver the next observer's start after its end.
						void Promise.resolve(pending).catch((err) => this.reportHandlerError(ext, event, err));
						continue;
					}
					const handlerResult = await pending;

					if (this.isSessionBeforeEvent(event) && handlerResult) {
						result = handlerResult as SessionBeforeEventResult;
						if (result.cancel) {
							return result as RunnerEmitResult<TEvent>;
						}
					}
				} catch (err) {
					this.reportHandlerError(ext, event, err);
				} finally {
					if (scope) scope.runner = undefined;
				}
				// A different switch or reload may have cancelled the dialog this hook awaited.
				if (this.isSessionBeforeEvent(event) && this.uiSignal.aborted) {
					return { cancel: true } as RunnerEmitResult<TEvent>;
				}
			}
		}

		return result as RunnerEmitResult<TEvent>;
	}

	/** Returns the event's own action unless a handler overrides it; the last override wins. */
	async emitCacheWarmingDecision(event: CacheWarmingDecisionEvent): Promise<CacheWarmingAction> {
		if (!this.hasHandlers(event.type)) return event.action;
		const ctx = this.createContext();
		let action = event.action;

		for (const { ext, handlers } of snapshotEventHandlers(this.extensions, event.type)) {
			for (const handler of handlers) {
				try {
					const result = (await this.callHandler(ext, handler, event, ctx)) as
						| CacheWarmingDecisionEventResult
						| undefined;
					if (result?.action !== undefined) action = result.action;
				} catch (err) {
					this.emitError({
						extensionPath: ext.path,
						event: event.type,
						error: err instanceof Error ? err.message : String(err),
						stack: err instanceof Error ? err.stack : undefined,
					});
				}
			}
		}

		return action;
	}

	async emitMessageEnd(event: MessageEndEvent): Promise<AgentMessage | undefined> {
		if (!this.hasHandlers("message_end")) return undefined;
		const ctx = this.createContext();
		let currentMessage = event.message;
		let modified = false;

		for (const { ext, handlers } of snapshotEventHandlers(this.extensions, "message_end")) {
			for (const handler of handlers) {
				try {
					const currentEvent: MessageEndEvent = { ...event, message: currentMessage };
					const handlerResult = (await this.callHandler(ext, handler, currentEvent, ctx)) as
						| MessageEndEventResult
						| undefined;
					if (!handlerResult?.message) continue;

					if (handlerResult.message.role !== currentMessage.role) {
						this.emitError({
							extensionPath: ext.path,
							event: "message_end",
							error: "message_end handlers must return a message with the same role",
						});
						continue;
					}

					currentMessage = handlerResult.message;
					modified = true;
				} catch (err) {
					const message = err instanceof Error ? err.message : String(err);
					const stack = err instanceof Error ? err.stack : undefined;
					this.emitError({
						extensionPath: ext.path,
						event: "message_end",
						error: message,
						stack,
					});
				}
			}
		}

		return modified ? currentMessage : undefined;
	}

	async emitToolResult(event: ToolResultEvent, signal?: AbortSignal): Promise<ToolResultEventResult | undefined> {
		if (!this.hasHandlers("tool_result")) return undefined;
		const ctx = this.createContext(signal);
		const currentEvent: ToolResultEvent = { ...event };
		let modified = false;

		for (const { ext, handlers } of snapshotEventHandlers(this.extensions, "tool_result")) {
			for (const handler of handlers) {
				try {
					const handlerResult = (await this.callHandler(ext, handler, currentEvent, ctx)) as
						| ToolResultEventResult
						| undefined;
					if (!handlerResult) continue;

					if (handlerResult.content !== undefined) {
						currentEvent.content = handlerResult.content;
						// Structured content that is not replaced along with the content may no longer match it.
						if (handlerResult.structuredContent === undefined) delete currentEvent.structuredContent;
						modified = true;
					}
					if (handlerResult.details !== undefined) {
						currentEvent.details = handlerResult.details;
						modified = true;
					}
					if (handlerResult.structuredContent !== undefined) {
						currentEvent.structuredContent = handlerResult.structuredContent;
						modified = true;
					}
					if (handlerResult.isError !== undefined) {
						currentEvent.isError = handlerResult.isError;
						modified = true;
					}
					if (handlerResult.usage !== undefined) {
						currentEvent.usage = handlerResult.usage;
						modified = true;
					}
				} catch (err) {
					const message = err instanceof Error ? err.message : String(err);
					const stack = err instanceof Error ? err.stack : undefined;
					this.emitError({
						extensionPath: ext.path,
						event: "tool_result",
						error: message,
						stack,
					});
				}
			}
		}

		if (!modified) {
			return undefined;
		}

		return {
			content: currentEvent.content,
			details: currentEvent.details,
			structuredContent: currentEvent.structuredContent,
			isError: currentEvent.isError,
			usage: currentEvent.usage,
		};
	}

	async emitToolCall(event: ToolCallEvent, signal?: AbortSignal): Promise<ToolCallEventResult | undefined> {
		if (!this.hasHandlers("tool_call")) return undefined;
		const ctx = this.createContext(signal);
		let result: ToolCallEventResult | undefined;

		for (const { ext, handlers } of snapshotEventHandlers(this.extensions, "tool_call")) {
			for (const handler of handlers) {
				const handlerResult = await this.callHandler(ext, handler, event, ctx);

				if (handlerResult) {
					result = handlerResult as ToolCallEventResult;
					if (result.block) {
						return result;
					}
				}
			}
		}

		return result;
	}

	async emitUserBash(event: UserBashEvent): Promise<UserBashEventResult | undefined> {
		if (!this.hasHandlers("user_bash")) return undefined;
		const ctx = this.createContext();

		for (const { ext, handlers } of snapshotEventHandlers(this.extensions, "user_bash")) {
			for (const handler of handlers) {
				try {
					const handlerResult = await this.callHandler(ext, handler, event, ctx);
					if (handlerResult === undefined) continue;
					if (!isUserBashEventResult(handlerResult)) {
						throw new Error(
							"Invalid user_bash handler result: return undefined for local execution or exactly one valid { operations } or { result } object",
						);
					}
					return handlerResult;
				} catch (err) {
					const message = err instanceof Error ? err.message : String(err);
					const stack = err instanceof Error ? err.stack : undefined;
					this.emitError({
						extensionPath: ext.path,
						event: "user_bash",
						error: message,
						stack,
					});
					throw err;
				}
			}
		}

		return undefined;
	}

	/**
	 * Run the request-time transforms in two phases. `context` handlers see the conversation
	 * only and Pi restores the prompt and tool state after each; `context_with_system`
	 * handlers then see the full transcript and their output is used as returned.
	 */
	async emitContext(
		messages: AgentMessage[],
		receiptCopies?: Map<AgentMessage, AgentMessage>,
	): Promise<AgentMessage[]> {
		if (!this.hasHandlers("context") && !this.hasHandlers("context_with_system")) return messages;
		const ctx = this.createContext();
		// A context handler can change subscriptions before the second phase. Otherwise
		// check and dispatch the very same snapshot so a new handler never sees shared data.
		const projections = this.hasHandlers("context")
			? undefined
			: snapshotEventHandlers(this.extensions, "context_with_system");
		let currentMessages = projections?.every(({ handlers }) => handlers.every(isContextProjection))
			? messages
			: structuredClone(messages);
		if (currentMessages !== messages) {
			for (let i = 0; i < messages.length; i++) copyToolVisibility(messages[i], currentMessages[i]);
		}
		// Associate the exact input (original or isolation copy), never replacements returned by handlers.
		if (receiptCopies) {
			for (const source of receiptCopies.keys()) {
				const index = messages.lastIndexOf(source);
				if (index >= 0) receiptCopies.set(source, currentMessages[index]);
				else receiptCopies.delete(source);
			}
		}

		for (const { ext, handlers } of snapshotEventHandlers(this.extensions, "context")) {
			for (const handler of handlers) {
				try {
					const visibleMessages = currentMessages.filter((message) => message.role !== "system");
					const visibleSnapshot = visibleMessages.slice();
					const event: ContextEvent = { type: "context", messages: visibleMessages };
					const handlerResult = (await this.callHandler(ext, handler, event, ctx)) as
						| ContextEventResult
						| undefined;

					// Handlers may return a new list or edit event.messages in place.
					const returned =
						handlerResult?.messages ??
						(sameMessages(visibleMessages, visibleSnapshot) ? undefined : visibleMessages);
					if (!returned) continue;
					currentMessages = restoreSystemMessages(currentMessages, visibleSnapshot, returned);
				} catch (err) {
					const message = err instanceof Error ? err.message : String(err);
					const stack = err instanceof Error ? err.stack : undefined;
					this.emitError({
						extensionPath: ext.path,
						event: "context",
						error: message,
						stack,
					});
				}
			}
		}

		for (const { ext, handlers } of projections ?? snapshotEventHandlers(this.extensions, "context_with_system")) {
			for (const handler of handlers) {
				try {
					const hadLeadingSystemMessage = currentMessages[0]?.role === "system";
					const event: ContextWithSystemEvent = { type: "context_with_system", messages: currentMessages };
					const handlerResult = (await this.callHandler(ext, handler, event, ctx)) as
						| ContextEventResult
						| undefined;
					currentMessages = handlerResult?.messages ?? currentMessages;
					// Providers read the prompt and initial tools from the leading system message.
					// Losing it is never intended; report it but honor the handler's output.
					if (hadLeadingSystemMessage && currentMessages[0]?.role !== "system") {
						this.emitError({
							extensionPath: ext.path,
							event: "context_with_system",
							error: "Handler removed the leading system message; the request has no prompt or initial tool declarations. Keep it at index 0 or replace a dropped prefix with getCurrentSystemMessage().",
						});
					}
				} catch (err) {
					const message = err instanceof Error ? err.message : String(err);
					const stack = err instanceof Error ? err.stack : undefined;
					this.emitError({
						extensionPath: ext.path,
						event: "context_with_system",
						error: message,
						stack,
					});
				}
			}
		}

		return currentMessages;
	}

	async emitBeforeProviderRequest(
		payload: unknown,
		requestModel?: Model<Api>,
		options?: { cacheWarm?: boolean },
	): Promise<unknown> {
		if (!this.hasHandlers("before_provider_request")) return payload;
		const ctx = this.createContext(undefined, requestModel);
		let currentPayload = payload;
		const cacheWarm = options?.cacheWarm === true ? { cacheWarm: true as const } : {};

		for (const { ext, handlers } of snapshotEventHandlers(this.extensions, "before_provider_request")) {
			for (const handler of handlers) {
				try {
					const event: BeforeProviderRequestEvent = {
						type: "before_provider_request",
						payload: currentPayload,
						...cacheWarm,
					};
					const handlerResult = await this.callHandler(ext, handler, event, ctx);
					if (handlerResult !== undefined) {
						currentPayload = handlerResult;
					}
				} catch (err) {
					const message = err instanceof Error ? err.message : String(err);
					const stack = err instanceof Error ? err.stack : undefined;
					this.emitError({
						extensionPath: ext.path,
						event: "before_provider_request",
						error: message,
						stack,
					});
				}
			}
		}

		return currentPayload;
	}

	async emitBeforeProviderHeaders(headers: ProviderHeaders, requestModel?: Model<Api>): Promise<ProviderHeaders> {
		if (!this.hasHandlers("before_provider_headers")) return headers;
		const ctx = this.createContext(undefined, requestModel);

		for (const { ext, handlers } of snapshotEventHandlers(this.extensions, "before_provider_headers")) {
			for (const handler of handlers) {
				try {
					// Handlers mutate `headers` in place; the return value is ignored.
					const event: BeforeProviderHeadersEvent = {
						type: "before_provider_headers",
						headers,
					};
					await this.callHandler(ext, handler, event, ctx);
				} catch (err) {
					const message = err instanceof Error ? err.message : String(err);
					const stack = err instanceof Error ? err.stack : undefined;
					this.emitError({
						extensionPath: ext.path,
						event: "before_provider_headers",
						error: message,
						stack,
					});
				}
			}
		}

		return headers;
	}

	async emitBeforeAgentStart(
		trigger: BeforeAgentStartTrigger,
		systemPromptOptions: BuildSystemPromptOptions,
	): Promise<BeforeAgentStartCombinedResult> {
		const currentOptions = normalizeBuildSystemPromptOptions(systemPromptOptions);
		const inheritedFiles = currentOptions.contextFiles;
		let lastLiveModel = this.getModel();
		const syncLiveModelIfSwitched = (): void => {
			const liveModel = this.getModel();
			if (liveModel === lastLiveModel) return;
			lastLiveModel = liveModel;
			currentOptions.model = liveModel
				? { id: liveModel.id, name: liveModel.name, provider: liveModel.provider }
				: undefined;
		};
		const renderCurrentSystemPrompt = (): string => {
			syncLiveModelIfSwitched();
			return buildSystemPrompt(currentOptions);
		};
		const ctx = Object.defineProperties(
			{},
			Object.getOwnPropertyDescriptors(this.createContext()),
		) as ExtensionContext;
		ctx.getSystemPrompt = () => {
			this.assertActive();
			return renderCurrentSystemPrompt();
		};
		ctx.getEffectiveSystemPromptOptions = () => {
			this.assertActive();
			syncLiveModelIfSwitched();
			return normalizeBuildSystemPromptOptions(currentOptions);
		};
		ctx.getContextFilesForDirectory = this.contextFileReader(currentOptions);
		const messages: NonNullable<BeforeAgentStartEventResult["message"]>[] = [];

		for (const { ext, handlers } of snapshotEventHandlers(this.extensions, "before_agent_start")) {
			for (const handler of handlers) {
				try {
					syncLiveModelIfSwitched();
					const event: BeforeAgentStartEvent = {
						...trigger,
						type: "before_agent_start",
						get systemPrompt() {
							return renderCurrentSystemPrompt();
						},
						systemPromptOptions: currentOptions,
					};
					const handlerResult = await this.callHandler(ext, handler, event, ctx);

					if (handlerResult) {
						const result = handlerResult as BeforeAgentStartEventResult;
						if (result.message) {
							messages.push({
								...result.message,
								origin: result.message.origin ?? extensionMessageOrigin(ext),
							});
						}
						if (result.systemPrompt !== undefined) {
							currentOptions.forceSystemPrompt = result.systemPrompt;
						}
					}
				} catch (err) {
					const message = err instanceof Error ? err.message : String(err);
					const stack = err instanceof Error ? err.stack : undefined;
					this.emitError({
						extensionPath: ext.path,
						event: "before_agent_start",
						error: message,
						stack,
					});
				}
			}
		}

		syncLiveModelIfSwitched();
		return {
			messages,
			systemPromptOptions: currentOptions,
			contextFilesReplaced: currentOptions.contextFiles !== inheritedFiles,
		};
	}

	async emitResourcesDiscover(
		cwd: string,
		reason: ResourcesDiscoverEvent["reason"],
	): Promise<{
		skillPaths: Array<{ path: string; extensionPath: string }>;
		promptPaths: Array<{ path: string; extensionPath: string }>;
		themePaths: Array<{ path: string; extensionPath: string }>;
	}> {
		const ctx = this.createContext();
		const skillPaths: Array<{ path: string; extensionPath: string }> = [];
		const promptPaths: Array<{ path: string; extensionPath: string }> = [];
		const themePaths: Array<{ path: string; extensionPath: string }> = [];

		for (const { ext, handlers } of snapshotEventHandlers(this.extensions, "resources_discover")) {
			for (const handler of handlers) {
				if (this.uiSignal.aborted) return { skillPaths, promptPaths, themePaths };
				try {
					const event: ResourcesDiscoverEvent = { type: "resources_discover", cwd, reason };
					const handlerResult = await this.callHandler(ext, handler, event, ctx);
					const result = handlerResult as ResourcesDiscoverResult | undefined;

					if (result?.skillPaths?.length) {
						skillPaths.push(...result.skillPaths.map((path) => ({ path, extensionPath: ext.path })));
					}
					if (result?.promptPaths?.length) {
						promptPaths.push(...result.promptPaths.map((path) => ({ path, extensionPath: ext.path })));
					}
					if (result?.themePaths?.length) {
						themePaths.push(...result.themePaths.map((path) => ({ path, extensionPath: ext.path })));
					}
				} catch (err) {
					const message = err instanceof Error ? err.message : String(err);
					const stack = err instanceof Error ? err.stack : undefined;
					this.emitError({
						extensionPath: ext.path,
						event: "resources_discover",
						error: message,
						stack,
					});
				}
			}
		}

		return { skillPaths, promptPaths, themePaths };
	}

	/** Emit input event. Transforms chain, "handled" short-circuits. */
	async emitInput(
		text: string,
		attachments: MediaContent[] | undefined,
		source: InputSource,
		streamingBehavior?: "steer" | "followUp",
		origin?: MessageOrigin,
	): Promise<InputEventResult> {
		if (!this.hasHandlers("input")) return { action: "continue" };
		const ctx = this.createContext();
		let currentText = text;
		let currentAttachments = attachments;

		for (const { ext, handlers } of snapshotEventHandlers(this.extensions, "input")) {
			for (const handler of handlers) {
				try {
					const event: InputEvent = {
						type: "input",
						text: currentText,
						...eventAttachments(currentAttachments),
						source,
						streamingBehavior,
						origin,
					};
					const result = (await this.callHandler(ext, handler, event, ctx)) as InputEventResult | undefined;
					if (result?.action === "handled") return result;
					if (result?.action === "transform") {
						currentText = result.text;
						if (result.attachments) currentAttachments = result.attachments;
						else if (result.images) currentAttachments = replacePromptImages(currentAttachments, result.images);
					}
				} catch (err) {
					this.emitError({
						extensionPath: ext.path,
						event: "input",
						error: err instanceof Error ? err.message : String(err),
						stack: err instanceof Error ? err.stack : undefined,
					});
				}
			}
		}
		return currentText !== text || currentAttachments !== attachments
			? { action: "transform", text: currentText, ...promptAttachments(currentAttachments) }
			: { action: "continue" };
	}
}
