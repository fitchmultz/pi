/**
 * AgentSession - Core abstraction for agent lifecycle and session management.
 *
 * This class is shared between all run modes (interactive, print, rpc).
 * It encapsulates:
 * - Agent state access
 * - Event subscription with automatic session persistence
 * - Model and thinking level management
 * - Compaction (manual and auto)
 * - Bash execution
 * - Session switching and branching
 *
 * Modes use this class and add their own I/O layer on top.
 */

import { readFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { setImmediate } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import {
	type AfterToolCallContext,
	type AfterToolCallResult,
	type Agent,
	type AgentContext,
	type AgentEvent,
	type AgentMessage,
	type AgentState,
	type AgentTool,
	type AgentToolCallOutcome,
	type BeforeToolCallContext,
	type BeforeToolCallResult,
	type PrepareNextTurnContext,
	runToolCall,
	type StreamFn,
	type ThinkingLevel,
} from "@earendil-works/pi-agent-core";
import {
	contentText,
	formatTruncatedResponseNotice,
	getContextToolSupport,
	getCurrentSystemMessage,
	getCurrentTools,
	getInitialSystemMessage,
	getProviderSummaryScope,
	getProviderSummaryStandIn,
	getToolStateChanges,
	isPersistentDeadlineExceeded,
	type MessageOrigin,
	normalizeContext,
	type PersistentOptions,
	type ProviderSummaryRequest,
	retryDelayMs,
	type TranscriptContext,
	toToolDeclaration,
} from "@earendil-works/pi-ai";
import type {
	Api,
	AssistantMessage,
	AuthResult,
	InputContent,
	MediaContent,
	Message,
	Model,
	ProviderHeaders,
	SystemMessage,
	ToolResultMessage,
	Usage,
	UserMessage,
} from "@earendil-works/pi-ai/compat";
import {
	clampThinkingLevel,
	cleanupSessionResources,
	getSupportedThinkingLevels,
	isContextOverflow,
	isRecoverableLength,
	isRetryableAssistantError,
	modelsAreEqual,
	persistentHistory,
	prepareApiProviderReload,
	type RetryCallbacks,
	streamSimple,
	supportsPersistentMode,
} from "@earendil-works/pi-ai/compat";
import {
	getAssistantContextUsageTokens,
	matchesContextModel,
	withoutContextUsageAnchor,
} from "@earendil-works/pi-ai/utils/estimate";
import { getContextSystemSupport } from "@earendil-works/pi-ai/utils/model-operations";
import { matchesModel } from "@earendil-works/pi-ai/utils/transform-messages";
import { isMcpInputSchemaDeclarable } from "@earendil-works/pi-mcp";
import { setTimeout as sleep } from "timers/promises";
import {
	createPersistentClock,
	refreshPersistentPrompt,
	renewPersistentBudget,
} from "../extensions/persistent/index.ts";
import {
	codemodeDirectCallError,
	type ToolSearchToolDetails,
	toolSearchRetry,
} from "../extensions/tool-search/tool.ts";
import { raceWithAbortSignal } from "../utils/abort.ts";
import { stripFrontmatter } from "../utils/frontmatter.ts";
import { processImage } from "../utils/image-process.ts";
import { normalizeToolResultImages } from "../utils/tool-result-images.ts";
import { formatNoApiKeyFoundMessage, formatNoModelSelectedMessage } from "./auth-guidance.ts";
import type { BackgroundWork } from "./background-work.ts";
import { type BashResult, executeBashWithOperations } from "./bash-executor.ts";
import { generateBugReportSummary } from "./bug-report.ts";
import type { CacheWarmer, CacheWarmingStatus } from "./cache-warmer.ts";
import {
	type CompactionPreparation,
	type CompactionResult,
	type CompactionSettings,
	collectEntriesForBranchSummary,
	compact,
	estimateContextTokens,
	estimateProjectedContextTokens,
	estimateTokens,
	generateBranchSummary,
	pendingMediaTurn,
	prepareCompaction,
	shouldCompact,
} from "./compaction/index.ts";
import { DEFAULT_THINKING_LEVEL, THINKING_LEVEL_OPTIONS } from "./defaults.ts";
import { captureHtmlSession, loadHtmlExport } from "./export-html.lazy.ts";
import { compatibleFlagValues, registeredFlagTypes } from "./extensions/flags.ts";
import {
	type AgentActivityOutcome,
	type AgentStartEvent,
	type BackgroundToolMessageDetails,
	type BackgroundToolResult,
	type BoundaryContextPreview,
	type CompactedRequestAdmission,
	type ContextUsage,
	type ExecuteToolOptions,
	type Extension,
	type ExtensionCommandContextActions,
	type ExtensionCompactionResult,
	type ExtensionErrorListener,
	type ExtensionMode,
	ExtensionRunner,
	type ExtensionUIContext,
	type InputSource,
	type ManagedHost,
	type MessageEndEvent,
	type MessageStartEvent,
	type MessageUpdateEvent,
	type RegisteredTool,
	type ReplacedSessionContext,
	type SendUserMessageHandler,
	type SessionBeforeCompactResult,
	type SessionBeforeTreeResult,
	type SessionBoundaryDraft,
	type SessionCompactEvent,
	type SessionCompactFailedEvent,
	type SessionStartEvent,
	type ShutdownHandler,
	type ToolDefinition,
	type ToolExecutionEndEvent,
	type ToolExecutionStartEvent,
	type ToolExecutionUpdateEvent,
	type ToolExposure,
	type ToolInfo,
	type ToolLoadout,
	type TreePreparation,
	type TurnStartEvent,
	wrapRegisteredTool,
} from "./extensions/index.ts";
import { type BeforeAgentStartTrigger, emitSessionShutdownEvent } from "./extensions/runner.ts";
import type { CustomMessageInput } from "./extensions/types.ts";
import { type GoogleApiRoute, usesGoogleApiSelection } from "./google-api.ts";
import { preconnectSessionHttp } from "./http-dispatcher.ts";
import { resolveJournalBlobStore } from "./journal-images.ts";
import { findStaleSources, getLoadedCodeSources, type StaleSource } from "./loaded-sources.ts";
import { createToolNameMatcher, isMcpToolName } from "./mcp-servers.ts";
import { type BashExecutionMessage, type CustomMessage, convertToLlm, visibleAssistantText } from "./messages.ts";
import { ModelRegistry } from "./model-registry.ts";
import type { ModelRuntime } from "./model-runtime.ts";
import { type NestedCallSummary, NestedToolCallRunner } from "./nested-tool-calls.ts";
import { eventAttachments, type PromptAttachments, promptAttachments } from "./prompt-attachments.ts";
import type { PromptProgress } from "./prompt-progress.ts";
import { type PromptTemplate, tryExpandPromptTemplate } from "./prompt-templates.ts";
import { fitContextImagesToRequestLimit } from "./request-image-budget.ts";
import { clearConfigValueCache } from "./resolve-config-value.ts";
import {
	DefaultResourceLoader,
	type ResourceExtensionPaths,
	type ResourceLoader,
	type ScopedContextTargets,
} from "./resource-loader.ts";
import { RunLifecycle, type RunRetryOutcome } from "./run-lifecycle.ts";
import {
	captureManagedWorkerRuntime,
	describeRuntime,
	RUNTIME_RECORD_ENTRY,
	type RuntimeRecordData,
} from "./runtime-record.ts";
import {
	contextFilesForDirectory,
	discoveryTarget,
	InstructionTargets,
	isCompactInstructionBinding,
	restoredInstructionTargets,
	scopedInstructionMessages,
} from "./scoped-instructions.ts";
import { resolveActiveSessionCwd, resolveSessionExecutionCwd } from "./session-cwd.ts";
import { exportSessionToDataFile, exportSessionToJsonl, parseExportTarget } from "./session-export.ts";
import {
	activeSessionBranch,
	type BranchSummaryEntry,
	type CompactionProviderSummary,
	type ContextEditEntry,
	getLatestCompactionEntry,
	getMessagesBeforeKept,
	projectionForAccounting,
	type ReadonlySessionProjection,
	readonlySessionEntries,
	readonlySessionHeader,
	type SessionEntry,
	SessionManager,
	type SessionProjection,
} from "./session-manager.ts";
import { type SessionUsageReport, sessionUsageReport } from "./session-usage.ts";
import {
	applyToolModifiers,
	type CacheWarmingMode,
	DEFAULT_TOOL_NAMES,
	type SettingsError,
	type SettingsManager,
} from "./settings-manager.ts";
import type { SlashCommandInfo, SlashCommandResult } from "./slash-commands.ts";
import { BUILTIN_PATH_PREFIX, createSyntheticSourceInfo, isSyntheticPath, type SourceInfo } from "./source-info.ts";
import {
	type BuildSystemPromptOptions,
	buildSystemPrompt,
	buildSystemPromptSections,
	buildSystemPromptUpdate,
	diffSystemPromptSections,
	type NormalizedBuildSystemPromptOptions,
	normalizeBuildSystemPromptOptions,
	resolveHostEnvironmentInfo,
	type SystemPromptModel,
} from "./system-prompt.ts";
import { getThemeByName, theme } from "./theme/theme.ts";
import { allowsModelCaller, allowsToolCaller } from "./tool-callers.ts";
import { projectToolVisibilityUsage } from "./tool-visibility-usage.ts";
import { type BashOperations, createLocalBashOperations } from "./tools/bash.ts";
import { createAllToolDefinitions } from "./tools/index.ts";
import { createToolDefinitionFromAgentTool } from "./tools/tool-definition-wrapper.ts";
import { addUsageToTotals, combineUsage, createUsageTotals } from "./usage-totals.ts";
import {
	findLatestResponse,
	getBranchSelection,
	getVirtualModelState,
	isVirtualModel,
	type ModelRoute,
	VIRTUAL_MODEL_STATE_ENTRY,
	type VirtualModelStateData,
} from "./virtual-models.ts";
import {
	attestWorkingSessionJournal,
	copyWorkingSession,
	copyWorkingSessionMemory,
	takeAdmittedWorkingSessionMemory,
	type WorkingSession,
	type WorkingSessionBoundary,
	type WorkingSessionCompactionInput,
	WorkingSessionGate,
	type WorkingSessionHold,
	type WorkingSessionHost,
	type WorkingSessionLaunch,
	type WorkingSessionMemory,
	type WorkingSessionSaveEvent,
} from "./working-session.ts";

const admittedWorkingSessionRestorers = new WeakMap<AgentSession, (state: WorkingSession) => void>();

/**
 * Internal startup helper: restores memory from a snapshot admitted by `working-session.ts`,
 * falling back to full validation if the snapshot does not carry a one-time admission token.
 */
export function restoreAdmittedWorkingSession(session: AgentSession, state: WorkingSession): void {
	const restore = admittedWorkingSessionRestorers.get(session);
	if (!restore) {
		session.restoreWorkingSession(state);
		return;
	}
	restore(state);
}

/**
 * Stream functions that resolve auth through a given ModelRuntime themselves, such as the one
 * createAgentSession installs. Summaries sent through them must not pass pre-resolved credentials:
 * the runtime would take them as an explicit API key instead of the stored OAuth login (#11520).
 */
const runtimeStreamFunctions = new WeakMap<StreamFn, { modelRuntime: ModelRuntime; googleApi: GoogleApiRoute }>();

/** Mark `streamFn` as resolving auth through `modelRuntime` on its own. */
export function markRuntimeStreamFunction(
	streamFn: StreamFn,
	modelRuntime: ModelRuntime,
	googleApi: GoogleApiRoute,
): void {
	runtimeStreamFunctions.set(streamFn, { modelRuntime, googleApi });
}

// ============================================================================
// Skill Block Parsing
// ============================================================================

/** Parsed skill block from a user message */
export interface ParsedSkillBlock {
	name: string;
	location: string;
	content: string;
	userMessage: string | undefined;
}

/**
 * Parse a skill block from message text.
 * Returns null if the text doesn't contain a skill block.
 */
export function parseSkillBlock(text: string): ParsedSkillBlock | null {
	const match = text.match(/^<skill name="([^"]+)" location="([^"]+)">\n([\s\S]*?)\n<\/skill>(?:\n\n([\s\S]+))?$/);
	if (!match) return null;
	return {
		name: match[1],
		location: match[2],
		content: match[3],
		userMessage: match[4]?.trim() || undefined,
	};
}

/** Tool execution events of calls a tool made through `ctx.executeTool()` carry `parentToolCallId`. */
type WithParentToolCallId<E> = E extends {
	type: "tool_execution_start" | "tool_execution_update" | "tool_execution_end";
}
	? E & { parentToolCallId?: string }
	: E;

/** Session-specific events that extend the core AgentEvent */
export type AgentSessionEvent =
	| WithParentToolCallId<Exclude<AgentEvent, { type: "agent_end" }>>
	| {
			type: "agent_end";
			messages: AgentMessage[];
			willRetry: boolean;
	  }
	| { type: "agent_settled"; aborted: boolean }
	| {
			type: "queue_update";
			steering: readonly string[];
			followUp: readonly string[];
	  }
	| { type: "compaction_start"; reason: "manual" | "threshold" | "overflow" }
	| { type: "entry_appended"; entry: SessionEntry }
	| { type: "session_info_changed"; name: string | undefined }
	| { type: "thinking_level_changed"; level: ThinkingLevel }
	| { type: "persistent_changed"; enabled: boolean }
	| {
			type: "compaction_end";
			reason: "manual" | "threshold" | "overflow";
			result: CompactionResult | undefined;
			aborted: boolean;
			willRetry: boolean;
			errorMessage?: string;
	  }
	| { type: "auto_retry_start"; attempt: number; maxAttempts: number; delayMs: number; errorMessage: string }
	| { type: "auto_retry_end"; success: boolean; attempt: number; finalError?: string }
	| {
			type: "summarization_retry_scheduled";
			attempt: number;
			maxAttempts: number;
			delayMs: number;
			errorMessage: string;
	  }
	| { type: "summarization_retry_attempt_start"; source: "branchSummary" }
	| {
			type: "summarization_retry_attempt_start";
			source: "compaction";
			reason: "manual" | "threshold" | "overflow";
	  }
	| { type: "summarization_retry_finished" }
	| { type: "bash_execution_update"; id?: string; delta: string };

/** Listener function for agent session events */
export type AgentSessionEventListener = (event: AgentSessionEvent) => void;

// ============================================================================
// Types
// ============================================================================

function withoutDeletedHeaders(headers: ProviderHeaders | undefined): Record<string, string> | undefined {
	return headers
		? Object.fromEntries(Object.entries(headers).filter((entry): entry is [string, string] => entry[1] !== null))
		: undefined;
}

type CustomMessageOptions = Parameters<ReplacedSessionContext["sendMessage"]>[1];

type DeferredSettledAction =
	| { kind: "prompt"; action: () => Promise<void>; onError?: PromptOptions["preflightRejected"] }
	| {
			kind: "custom";
			message: Pick<CustomMessage, "customType" | "details">;
			action: (handoff: () => void) => Promise<void>;
	  };

interface ReloadOptions {
	beforeRetire?: () => void;
	beforeSessionStart?: () => void | Promise<void>;
	onSettingsWriteError?: (error: SettingsError) => void;
}

export interface AgentSessionConfig {
	agent: Agent;
	sessionManager: SessionManager;
	/** Agent directory used by this runtime, if different from the journal manager's directory. */
	agentDir?: string;
	settingsManager: SettingsManager;
	cwd: string;
	/** Models to cycle through with Ctrl+P (from --models flag) */
	scopedModels?: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>;
	/** Resource loader for extensions, skills, prompts, themes, context files, and system prompt */
	resourceLoader: ResourceLoader;
	/** SDK custom tools registered outside extensions */
	customTools?: ToolDefinition[];
	/** Canonical model/auth runtime used by coding-agent internals. */
	modelRuntime: ModelRuntime;
	/** @internal Direct SDK sessions own the runtime they create, not a host's shared runtime. */
	ownsModelRuntime?: boolean;
	/** Keeps the prompt cache entry of the last session request warm. */
	cacheWarmer?: Pick<CacheWarmer, "cancel" | "status" | "onAgentSettled" | "onModeChanged" | "onWarmed">;
	/** Initial active built-in tool names. Default: [read, bash, edit, write] */
	initialActiveToolNames?: string[];
	/**
	 * Whether the initial tools come from the `defaultTools` setting. When true, a resumed session
	 * replaces them with the loadout its transcript records, with `defaultToolModifiers` applied, and
	 * reload activates tools newly added to the setting. Tools removed from it stay active. The
	 * setting's `-name` entries also keep tools inactive that registering would activate.
	 */
	usesDefaultTools?: boolean;
	/**
	 * `+name`/`-name` entries applied on top of the `defaultTools` setting, from `--tools`. Reload
	 * applies them to the reloaded setting too, so a removed tool stays removed. A `-name` entry also
	 * keeps a tool inactive that registering would activate.
	 */
	defaultToolModifiers?: string[];
	/**
	 * Optional allowlist of tool names or patterns (`*` matches any characters). When provided, only
	 * matching tools are exposed. A non-empty list without `mcp__` entries also keeps MCP tools
	 * registered for codemode and tool_search; only tool_search can declare them. An empty list
	 * exposes no tools.
	 */
	allowedToolNames?: string[];
	/** Optional denylist of tool names or patterns. When provided, matching tools are not exposed. */
	excludedToolNames?: string[];
	/**
	 * Override base tools (useful for custom runtimes).
	 *
	 * These are synthesized into minimal ToolDefinitions internally so AgentSession can keep
	 * a definition-first registry even when callers provide plain AgentTool instances.
	 */
	baseToolsOverride?: Record<string, AgentTool>;
	/** Mutable ref used by Agent to access the current ExtensionRunner */
	extensionRunnerRef?: { current?: ExtensionRunner };
	/** Session start event metadata emitted when extensions bind to this runtime. */
	sessionStartEvent?: SessionStartEvent;
	/** Override the initial `pi.runtime` trigger while keeping `sessionStartEvent.reason` unchanged. */
	runtimeTrigger?: RuntimeRecordData["trigger"];
}

export interface ExtensionBindings {
	uiContext?: ExtensionUIContext;
	mode?: ExtensionMode;
	managedHost?: ManagedHost;
	commandContextActions?: ExtensionCommandContextActions;
	abortHandler?: () => void;
	shutdownHandler?: ShutdownHandler;
	onError?: ExtensionErrorListener;
}

export type QueuedInputDisposition = "handled" | "queued";
export type PromptDisposition = QueuedInputDisposition | "started";
export type QueuedPrompt = { text: string; origin?: MessageOrigin } & PromptAttachments;

function contextBudgetSnapshot(model: Model<Api>) {
	const { provider, underlyingProvider, api, id, contextWindow, contextUsageApis } = model;
	return {
		provider,
		underlyingProvider,
		api,
		id,
		contextWindow,
		contextUsageApis: contextUsageApis?.slice(),
		toolSupport: getContextToolSupport(model),
		systemSupport: getContextSystemSupport(model),
	};
}

function promptLabels(messages: readonly AgentMessage[], saved?: string[]): Map<UserMessage, string> {
	const labels = new Map<UserMessage, string>();
	for (const message of messages) {
		if (message.role === "user") labels.set(message, saved?.[labels.size] ?? contentText(message.content, ""));
	}
	return labels;
}

function isHumanInput(input: { origin?: MessageOrigin }): boolean {
	return input.origin?.kind === "human";
}

function userPrompts(messages: readonly AgentMessage[]): QueuedPrompt[] {
	const prompts: QueuedPrompt[] = [];
	for (const message of messages) {
		if (message.role !== "user") continue;
		const { content, origin } = message;
		const attachments = typeof content === "string" ? undefined : content.filter((part) => part.type !== "text");
		prompts.push({
			text: contentText(content, ""),
			...promptAttachments(attachments),
			origin: origin ?? { kind: "unknown" },
		});
	}
	return prompts;
}

type PreparedPrompt = { text: string; attachments?: MediaContent[]; origin?: MessageOrigin };
type UserInputOptions = { source?: InputSource; origin?: MessageOrigin };

/** Options for AgentSession.prompt() */
export interface PromptOptions extends PromptAttachments {
	/** Whether to dispatch extension commands and expand skill commands and prompt templates (default: true) */
	expandPromptTemplates?: boolean;
	/** When busy, how to queue the message. Defaults to "steer". */
	streamingBehavior?: "steer" | "followUp";
	/** Reject busy submissions instead of joining the active run or waiting for manual compaction. */
	rejectWhenBusy?: boolean;
	/** Source of input for extension input event handlers. Defaults to "interactive". */
	source?: InputSource;
	/** Author of the input. Omit for direct human input; other callers should supply their actual origin. */
	origin?: MessageOrigin;
	/** Internal hook for RPC and extension sends. Not called if the prompt is rejected. */
	preflightResult?: (disposition: PromptDisposition) => void;
	/** Internal hook for admission errors after a settled-handler deferral. Immediate errors reject prompt(). */
	preflightRejected?: (error: unknown) => void;
}

type DispatchPromptOptions = PromptOptions & {
	command?:
		| { kind: "invocation"; runner: ExtensionRunner; report: (result: SlashCommandResult) => void }
		| { kind: "expanded"; text: string };
};

type CompactionInput = { generation: number | undefined } & (
	| (Extract<WorkingSessionCompactionInput, { kind: "user" }> & {
			preflight?: Promise<PreparedPrompt | undefined>;
	  })
	| (Extract<WorkingSessionCompactionInput, { kind: "custom" }> & {
			preflight?: Promise<CustomMessage>;
	  })
);
type CompactionUserInput = Extract<CompactionInput, { kind: "user" }>;
type CompactionCustomInput = Extract<CompactionInput, { kind: "custom" }>;

type CompactionDispatch = {
	signal: AbortSignal;
	queueOnly: boolean;
	entry: CompactionUserInput;
};

type ManualCompaction = { controller: AbortController; generation: number; active: boolean };
const COMPACTION_PROMPT_ERROR =
	"Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.";

/** Options for model/thinking mutations. */
export interface ModelMutationOptions {
	/** Persist the new value to global defaults. Defaults to session-only. */
	persist?: boolean;
}

/** Result from cycleModel() */
export interface ModelCycleResult {
	model: Model<any>;
	thinkingLevel: ThinkingLevel;
	/** Whether cycling through scoped models (--models flag) or all available */
	isScoped: boolean;
}

/** Session statistics for /session command */
export interface SessionStats {
	sessionFile: string | undefined;
	sessionId: string;
	userMessages: number;
	assistantMessages: number;
	toolCalls: number;
	toolResults: number;
	totalMessages: number;
	tokens: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		total: number;
	};
	cost: number;
	contextUsage?: ContextUsage;
}

interface ToolDefinitionEntry {
	definition: ToolDefinition;
	sourceInfo: SourceInfo;
}

interface BackgroundToolRun {
	/** Run ID, which is the id of the model-issued tool call that started the run. */
	runId: string;
	customType: string;
	/**
	 * Aborts the work on session abort, dispose, reload, replacement, or tree navigation. Aborting it
	 * cancels the run: its usage is still recorded, its store write and message are not.
	 */
	controller: AbortController;
	/** The assistant message that issued the launching call, used as the origin of late nested calls. */
	originAssistant: AssistantMessage;
	/** Explicit local paths visited by this run. A cancelled run never publishes them. */
	instructionDirs: InstructionTargets;
	/** Set once the launching tool result is persisted, so no completion can precede its receipt. */
	receiptReady: boolean;
	/** Resolves when the work and its usage bookkeeping are complete, however the run ends. */
	settled: Promise<void>;
	state: BackgroundToolRunState;
}

type BackgroundToolRunState =
	| { status: "running" }
	| {
			status: "settled";
			result: BackgroundToolResult<unknown>;
			nested: NestedCallSummary | undefined;
			/**
			 * A save hold preserves the next step. Cancellation skips the commit and message without
			 * repeating usage already recorded.
			 */
			due: "commit" | "usage" | "message";
	  };

/**
 * Time limit of an Anthropic 1-line provider summary block request. The slowest measured request
 * took 12.9 s (a 326k-token conversation whose cache had expired); past the limit the compaction
 * is stored without a block.
 */
const PROVIDER_SUMMARY_TIMEOUT_MS = 30_000;

/**
 * Time limit of an OpenAI Responses `compaction_trigger` request. Measured at 43.87s on a dense
 * ~100k-token coding transcript (3,147 output tokens at high reasoning on `gpt-6.2-sol`), so 120s
 * gives ~2.7x headroom comparable to Anthropic's 12.9s -> 30s ratio.
 */
const OPENAI_PROVIDER_SUMMARY_TIMEOUT_MS = 120_000;

/** The usage to store on a compaction entry: the summary's plus the block request's. */
function withProviderSummaryUsage(
	usage: Usage | undefined,
	providerSummary: CompactionProviderSummary | undefined,
): Usage | undefined {
	if (!providerSummary?.usage) return usage;
	return usage ? combineUsage(usage, providerSummary.usage) : providerSummary.usage;
}

function estimateMessagesTokens(
	messages: readonly AgentMessage[],
	hiddenDeclarations?: ReadonlySet<string>,
	model?: Model<Api>,
): number {
	let tokens = 0;
	for (const message of messages) {
		tokens += estimateTokens(message, hiddenDeclarations, model);
	}
	return tokens;
}

/** Where the leaf moves when the tree is navigated to an entry. */
export interface TreeNavigationTarget {
	/** New leaf, or null for the root */
	newLeafId: string | null;
	/** Text of a selected user or custom message, put back in the editor */
	editorText?: string;
}

/**
 * Resolve where the leaf moves when navigating the tree to an entry. A user or custom message
 * moves the leaf to its parent and returns its text for the editor; any other entry becomes the leaf.
 */
export function resolveTreeNavigationTarget(entry: SessionEntry): TreeNavigationTarget {
	if (entry.type === "message" && entry.message.role === "user") {
		return { newLeafId: entry.parentId, editorText: contentText(entry.message.content, "") };
	}
	if (entry.type === "custom_message") {
		return { newLeafId: entry.parentId, editorText: contentText(entry.content, "") };
	}
	return { newLeafId: entry.id };
}

// ============================================================================
// AgentSession Class
// ============================================================================

/**
 * Index of the model to cycle to, or undefined when there is nothing to switch to.
 * When the current model is not in the list (currentIndex -1), forward picks the first
 * entry and backward the last, so a one-entry list still selects its only model.
 */
function getNextCycleIndex(
	currentIndex: number,
	length: number,
	direction: "forward" | "backward",
): number | undefined {
	if (length === 0) return undefined;
	if (currentIndex === -1) return direction === "forward" ? 0 : length - 1;
	if (length === 1) return undefined;
	return direction === "forward" ? (currentIndex + 1) % length : (currentIndex - 1 + length) % length;
}

export class AgentSession {
	readonly workingSessionGate = new WorkingSessionGate();
	/** An acquisition waiting for an eligible boundary; once granted, the gate's reservation owns it. */
	private _workingSessionRequest?: {
		boundary: WorkingSessionBoundary;
		entries: "inline" | "journal";
		resolve: (hold: WorkingSessionHold) => void;
		reject: (error: unknown) => void;
		onInvalidate?: (reason: string) => void;
	};
	private _workingSessionHost?: WorkingSessionHost;
	private _workingSessionReady = true;
	private _workingSessionMode?: WorkingSession["mode"];
	workingSessionLaunch?: WorkingSessionLaunch;
	private _restoredWorkingSession = false;
	/** Startup record of a restored working session, kept off the journal until its first agent run. */
	private _heldRuntimeRecord?: RuntimeRecordData;
	readonly agent: Agent;
	readonly sessionManager: SessionManager;
	readonly settingsManager: SettingsManager;

	private _scopedModels: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>;

	// Event subscription state
	private _unsubscribeAgent?: () => void;
	private _eventListeners: AgentSessionEventListener[] = [];
	private _promptProgressListeners: Array<(progress: PromptProgress) => void> = [];
	/** Covers the whole activity, including recovery and pre-settlement hooks after Agent.signal ends. */
	private _agentRunAbortController: AbortController | undefined;
	/** A committed threshold cut attaches admission observers to the current foreground run, not the low-level loop. */
	private _beforeCompactedRequest: Array<(request: CompactedRequestAdmission) => void> | undefined;
	private get _isAgentRunActive(): boolean {
		return this._agentRunAbortController !== undefined;
	}
	private get _agentRunAbortRequested(): boolean {
		return this._agentRunAbortController?.signal.aborted ?? false;
	}
	private _promptPreflightCount = 0;
	private readonly _idleWaits = new Map<"foreground" | "settled", PromiseWithResolvers<void>>();

	/** Identical captions (including image-only prompts) can be in both queues while another is in flight. */
	private _steeringMessages = new Map<UserMessage, string>();
	private _followUpMessages = new Map<UserMessage, string>();
	/** Selected input still needs image normalization after the editable queue is cleared. */
	private readonly _queuedImages = new WeakSet<UserMessage>();
	/** Turn-triggering input held across manual compaction, in submission order. */
	private _compactionInputs: CompactionInput[] = [];
	/** Covers an active or reserved compaction-prompt flush; keeps isIdle false and aborts on session.abort()/dispose(). */
	private _compactionFlushAbortController: AbortController | undefined = undefined;
	/** Monotonic counter incremented on session.abort() so an aborted compaction never flushes queued prompts later. */
	private _sessionAbortGeneration = 0;
	/** Messages queued to be included with the next user prompt as context ("asides"). */
	private _pendingNextTurnMessages: CustomMessage[] = [];
	/** Context-only custom messages queued during a run, flushed once the current turn's tool results are in. */
	private _pendingCustomMessages: CustomMessage[] = [];
	private _instructionDirs = new InstructionTargets();
	private readonly _settingsRunWorkingSessionActivity: typeof this.settingsManager.runWorkingSessionActivity;

	// Compaction state
	private _manualCompaction: ManualCompaction | undefined;
	private _autoCompactionAbortController: AbortController | undefined = undefined;
	/** Set while a provider summary block is requested. Aborting it leaves the compaction itself in place. */
	private _providerSummaryAbortController: AbortController | undefined = undefined;
	private _overflowRecoveryAttempted = false;

	// Branch summarization state
	private _branchSummaryAbortController: AbortController | undefined = undefined;

	// Retry state
	private _retryAbortController: AbortController | undefined = undefined;
	private _retryAttempt = 0;
	/**
	 * Failed response that the next request repeats, set by auto-retry and overflow recovery. The
	 * retry is routed with it as `failed`, since the context no longer contains it.
	 */
	private _failedResponse: AssistantMessage | undefined;

	// Bash execution state
	private readonly _bashRuns = new Map<AbortController, Promise<void>>();
	private _pendingBashMessages: BashExecutionMessage[] = [];

	// Extension system
	private _extensionRunner!: ExtensionRunner;
	private _loadedExtensions: readonly Extension[] = [];
	private _reloadingRunner?: ExtensionRunner;
	private _turnIndex = 0;
	private readonly _entryIdsByMessage = new WeakMap<object, string>();
	private readonly _boundaryDispatchedMessages = new WeakSet<object>();
	private _lastAssistantResponse?: {
		message: AssistantMessage;
		model: Model<Api> | undefined;
		selection: Model<Api> | undefined;
	};
	private _lastActivityOutcome: AgentActivityOutcome = "completed";
	private _runLifecycle: RunLifecycle | undefined;
	private _settledEmission: PromiseWithResolvers<void> | undefined;
	private readonly _deferredSettledActions: DeferredSettledAction[] = [];
	private readonly _settledBatches = new Set<{ actions: DeferredSettledAction[]; next: number }>();

	private _resourceLoader: ResourceLoader;
	private _customTools: ToolDefinition[];
	private _baseToolDefinitions: Map<string, ToolDefinition> = new Map();
	private _cwd: string;
	private _extensionRunnerRef?: { current?: ExtensionRunner };
	private _initialActiveToolNames?: string[];
	/**
	 * Tools of the restored or reloaded loadout that are unregistered or hidden. They activate
	 * when available unless a selection drops them or a run starts outside a working-session restore.
	 */
	private _pendingToolNames = new Set<string>();
	/** Tools removed from the live or restored selection, including normally inactive extension tools. */
	private _restoredDeactivatedToolNames = new Set<string>();
	private _warnedUnavailableSavedMcpTools = false;
	/** The restored or reloaded loadout that `_pendingToolNames` belongs to. */
	private _restoredToolNames = new Set<string>();
	private _usesDefaultTools: boolean;
	private _defaultToolModifiers: string[];
	/** Original patterns retained for native working-session persistence. */
	private _allowedToolNames?: string[];
	private _excludedToolNames?: string[];
	/** Matches the `--tools` entries: tool names or patterns. */
	private _allowedTools?: (name: string) => boolean;
	/**
	 * Whether the allowlist filters MCP tools: it is empty (`--no-tools`) or names an MCP tool
	 * (`mcp__*`). Otherwise it keeps MCP tools registered for codemode and tool_search.
	 */
	private _allowlistFiltersMcp = false;
	private _excludedTools?: (name: string) => boolean;
	private _baseToolsOverride?: Record<string, AgentTool>;
	private _sessionStartEvent: SessionStartEvent;
	private _runtimeTrigger?: RuntimeRecordData["trigger"];
	private _extensionsBound = false;
	private _extensionUIContext?: ExtensionUIContext;
	private _extensionMode: ExtensionMode = "print";
	private _managedHost: ManagedHost | undefined;
	private _extensionCommandContextActions?: ExtensionCommandContextActions;
	private _extensionAbortHandler?: () => void;
	private _extensionShutdownHandler?: ShutdownHandler;
	private _extensionErrorListener?: ExtensionErrorListener;
	private _extensionErrorUnsubscriber?: () => void;

	private _modelRuntime: ModelRuntime;
	private readonly _ownsModelRuntime: boolean;
	private _modelRuntimeDisposal?: Promise<void>;
	private readonly _modelRegistry: ModelRegistry;
	private _prewarmInFlight = false;
	private readonly _agentDir: string;
	private _cacheWarmer: AgentSessionConfig["cacheWarmer"];

	// Tool registry for extension getTools/setTools
	private _toolRegistry: Map<string, AgentTool> = new Map();
	private toolRegistryVersion = 0;
	private readonly _persistentClock = createPersistentClock(this);
	private _openAIRequest?: { model: Model<Api>; signIn: boolean };
	/** Created on the first `ctx.executeTool()` call or background run. */
	private _nestedToolCalls: NestedToolCallRunner | undefined;
	/**
	 * ponytail: these live and die with the process. Work that must survive pi belongs in the durable
	 * job framework (the `background_command` builtin), not in a run held only by this map.
	 */
	private readonly _backgroundRuns = new Map<string, BackgroundToolRun>();
	private _backgroundDelivery: Promise<void> | undefined;
	private _backgroundDeliveryRequested = false;
	/** Pause delivery while manual compactions await foreground shutdown, without blocking waitForIdle(). */
	private _startingManualCompactions = 0;
	/** Blocks delivery during synchronous disposal callbacks, before every run has been aborted. */
	private _disposed = false;
	/** Registered tools whose caller policy excludes model declarations. */
	private _modelExcludedDeclarations = new Set<string>();
	private _nonDeclarableMcpTools = new Set<string>();
	/** Explicitly hidden by `prepareLoadout`, unlike tools only excluded from direct calls. */
	private _loadoutHiddenDeclarations = new Set<string>();
	/** Declarations to remove from requests, including those hidden by `prepareLoadout`. */
	private _hiddenDeclarationsRaw: ReadonlySet<string> = new Set();
	/** Hidden declarations at request projection, before a tool or handler can change the loadout. */
	private _requestHiddenDeclarations?: ReadonlySet<string>;
	private _toolDefinitions: Map<string, ToolDefinitionEntry> = new Map();
	private _toolPromptSnippets: Map<string, string> = new Map();
	private _toolPromptGuidelines: Map<string, string[]> = new Map();
	/** Pending coalesced loadout + prompt refresh after batch inactive tool registrations. */
	private _toolLoadoutDirty = false;
	private _toolLoadoutFlushScheduled = false;

	private _baseSystemPromptOptions!: NormalizedBuildSystemPromptOptions;
	/** Prompt options after before_agent_start mutations for the active run. */
	private _runSystemPromptOptions?: NormalizedBuildSystemPromptOptions;
	private _runContextFilesReplaced = false;
	private _runPersistentClockMode: "client" | "none" = "none";
	private _persistentPromptOverridden = false;
	/** Physical route from preflight through the response and any recovery of a failed attempt. */
	private _requestModel?: { catalog: Model<Api>; selection: Model<Api> | undefined };
	private _contextUsageCache?: {
		sessionId: string;
		leaf: SessionEntry;
		model: ReturnType<typeof contextBudgetSnapshot>;
		value: ContextUsage;
	};

	constructor(config: AgentSessionConfig) {
		this.agent = config.agent;
		this.sessionManager = config.sessionManager;
		admittedWorkingSessionRestorers.set(this, (state) => {
			this.workingSessionGate.beforeMutation();
			this._applyRestoredWorkingSessionMemory(takeAdmittedWorkingSessionMemory(state));
		});
		this._agentDir = config.agentDir ?? config.sessionManager.getAgentDir();
		this.settingsManager = config.settingsManager;
		this._scopedModels = config.scopedModels ?? [];
		this._resourceLoader = config.resourceLoader;
		this._customTools = config.customTools ?? [];
		this._cwd = config.cwd;
		this._modelRuntime = config.modelRuntime;
		this._ownsModelRuntime = config.ownsModelRuntime ?? false;
		this._modelRegistry = new ModelRegistry(config.modelRuntime);
		this._cacheWarmer = config.cacheWarmer;
		if (this._cacheWarmer) {
			this._cacheWarmer.onWarmed = (entry) => this._emit({ type: "entry_appended", entry });
		}
		this._extensionRunnerRef = config.extensionRunnerRef;
		this._initialActiveToolNames = config.initialActiveToolNames;
		this._usesDefaultTools = config.usesDefaultTools ?? false;
		this._defaultToolModifiers = config.defaultToolModifiers ?? [];
		this._setToolFilters(config.allowedToolNames, config.excludedToolNames);
		this._baseToolsOverride = config.baseToolsOverride;
		this._sessionStartEvent = config.sessionStartEvent ?? { type: "session_start", reason: "startup" };
		this._runtimeTrigger = config.runtimeTrigger;

		// Always subscribe to agent events for internal handling
		// (session persistence, extensions, auto-compaction, retry logic)
		this._unsubscribeAgent = this.agent.subscribe(this._handleAgentEvent);
		this._installAgentToolHooks();
		this._installAgentNextTurnRefresh();
		this._installAgentRequestProjection();
		this._installAgentBoundaryHooks();
		this._installHiddenDeclarationsProjection();
		this._installAgentForcedPromptProjection();
		this.agent.canSteer = () => this._extensionRunner.supportsLiveSteering();
		this.agent.prepareSteering = (messages, model, signal) => this._prepareSteering(messages, model, signal);
		this.agent.onSteeringChange = ({ kind, messages }) => {
			if (kind === "restored") {
				this._steeringMessages = new Map([...promptLabels(messages), ...this._steeringMessages]);
			} else {
				for (const message of messages) this._steeringMessages.delete(message);
			}
			this._emitQueueUpdate();
		};
		this.agent.preparePersistentRequest = (model, context, transcript) =>
			this._preparePersistentRequest(model, context, transcript);

		if (this.persistentRequested && !this.persistent) {
			this.agent.setPersistent(false);
			this.sessionManager.appendPersistentChange(false);
		} else if (this.model && this._requiresHostedMode(this.model)) {
			this.agent.setPersistent(true);
		}
		this._buildRuntime({ activeToolNames: this._initialActiveToolNames });
		if (this._usesDefaultTools) this._restoreToolsFromTranscript(this._defaultToolModifiers);
		this._syncPersistentClock();
		this._settingsRunWorkingSessionActivity = (action) => this.workingSessionGate.run(action);
		this.agent.beforeMutation = this.workingSessionGate.beforeMutation;
		this.sessionManager.beforeMutation = this.workingSessionGate.beforeMutation;
		this.settingsManager.beforeMutation = this.workingSessionGate.beforeMutation;
		this.settingsManager.runWorkingSessionActivity = this._settingsRunWorkingSessionActivity;
		this.agent.onTurnBoundary = () => this._grantWorkingSession("turn");
		this.workingSessionGate.onIdle = () => {
			this._flushBackgroundRuns();
			if (!this.isSettling) this._resolveIdleWaitIfIdle();
		};
		this.agent.onIdle = this.workingSessionGate.onIdle;
	}

	bindWorkingSessionHost(host: WorkingSessionHost): void {
		this.workingSessionGate.beforeMutation();
		if (this._workingSessionMode) {
			if (this._workingSessionMode.kind !== host.kind)
				throw new Error(`Working session requires native ${this._workingSessionMode.kind} mode`);
			host.restore(this._workingSessionMode.data);
			this._workingSessionMode = undefined;
		}
		this._workingSessionHost = host;
	}

	setWorkingSessionReady(ready: boolean): void {
		this.workingSessionGate.beforeMutation();
		this._workingSessionReady = ready;
		if (ready) void this._grantWorkingSession("settled");
	}

	get workingSessionReady(): boolean {
		return this._workingSessionReady;
	}

	get workingSessionMode(): WorkingSession["mode"] {
		return this._workingSessionMode;
	}

	/** Await a native cut without consuming accepted queues. */
	async acquireWorkingSession(
		options: {
			boundary?: WorkingSessionBoundary;
			/** Take a settled cut now or refuse; never wait for new idle during final exit. */
			requireIdle?: boolean;
			/** Persisted sessions use their journal by default. Request inline entries for a portable snapshot. */
			entries?: "inline" | "journal";
			signal?: AbortSignal;
			onInvalidate?: (reason: string) => void;
		} = {},
	): Promise<WorkingSessionHold> {
		this._flushToolLoadoutIfDirty();
		if (this.workingSessionGate.inActivity)
			throw new Error("Cannot acquire a working session from an active native callback");
		if (this._workingSessionRequest || this.workingSessionGate.reserved)
			throw new Error("Native working session acquisition already active");
		if (options.requireIdle && !this._canGrantWorkingSession("settled"))
			throw new Error("Native working session is not ready or still has admitted work");
		if (!this._resourceLoader.getWorkingSessionResources)
			throw new Error("Native working-session capture requires ResourceLoader persistence support");
		if (!this.workingSessionLaunch)
			throw new Error("Native working-session capture requires an explicit workingSessionLaunch agent directory");
		options.signal?.throwIfAborted();
		return new Promise<WorkingSessionHold>((resolve, reject) => {
			const abort = () => {
				const reason = options.signal?.reason ?? new Error("Working session acquisition cancelled");
				const reservation = this.workingSessionGate.reservation;
				if (reservation) {
					this.workingSessionGate.invalidate("Native working-session acquisition cancelled");
					reject(reason);
					void reservation.release();
				} else {
					this._workingSessionRequest = undefined;
					reject(reason);
				}
			};
			options.signal?.addEventListener("abort", abort, { once: true });
			this._workingSessionRequest = {
				boundary: options.boundary ?? "settled",
				entries: options.entries ?? "journal",
				resolve: (hold) => {
					hold.signal.addEventListener("abort", () => options.signal?.removeEventListener("abort", abort), {
						once: true,
					});
					resolve(hold);
				},
				reject: (error) => {
					options.signal?.removeEventListener("abort", abort);
					reject(error);
				},
				onInvalidate: options.onInvalidate,
			};
			void this._grantWorkingSession("settled");
		});
	}

	private _canGrantWorkingSession(boundary: WorkingSessionBoundary): boolean {
		if (
			!this._workingSessionReady ||
			this.workingSessionGate.reserved ||
			this.workingSessionGate.busy ||
			this.isBashRunning
		) {
			return false;
		}
		return boundary === "settled" ? this.isIdle && !this.isSettling : !this.isCompacting && !this.isRetrying;
	}

	private async _grantWorkingSession(boundary: WorkingSessionBoundary): Promise<void> {
		const request = this._workingSessionRequest;
		if (!request || (boundary === "turn" && request.boundary !== "turn") || !this._canGrantWorkingSession(boundary))
			return;
		this._workingSessionRequest = undefined;
		const reservation = this.workingSessionGate.reserve(request.onInvalidate);
		this._cacheWarmer?.cancel();
		try {
			if (!this.workingSessionLaunch || !this._resourceLoader.getWorkingSessionResources)
				throw new Error("Native working-session persistence owner is unavailable");
			const event: WorkingSessionSaveEvent = {
				type: "working_session_save",
				boundary,
				signal: reservation.signal,
				invalidate: (reason) => this.workingSessionGate.invalidate(reason),
				appendEntry: (customType, data) => {
					reservation.append(() => this.sessionManager.appendCustomEntry(customType, data));
				},
			};
			const blockers = await this._extensionRunner.emitWorkingSessionSave(event);
			if (this._workingSessionHost) {
				const result = await this._workingSessionHost.readiness(event);
				blockers.push(...(result?.blockers ?? []));
			}
			// Neither live background work nor a settled result awaiting delivery is in the snapshot;
			// keep it instead of cancelling accepted work, and let the caller decide whether to sleep.
			for (const run of this._backgroundRuns.values()) {
				blockers.push(
					run.state.status === "running"
						? `Background run ${run.runId} is active`
						: `Background run ${run.runId} is awaiting delivery`,
				);
			}
			reservation.endPreparation();
			if (this._extensionRunner.hasPendingUI) blockers.push("Unresolved extension UI");
			if (this._workingSessionMode && !this._workingSessionHost)
				blockers.push(`Native ${this._workingSessionMode.kind} mode has not restored its buffers`);
			await this.settingsManager.flushWorkingSession();
			this.sessionManager.flushWorkingSession();
			reservation.signal.throwIfAborted();
			reservation.invalidated.throwIfAborted();
			if (this.workingSessionGate.busy) throw new Error("Native activity changed during save preparation");
			const queues = this.agent.getQueuedMessages();
			const header = readonlySessionHeader(this.sessionManager);
			if (!header) throw new Error("Native session header missing");
			const activeTools = this.getActiveToolNames();
			const defaultToolDeltas =
				this._usesDefaultTools && !this._allowedTools ? this._computeDefaultToolDeltas(activeTools) : undefined;
			const journal =
				request.entries === "journal" && this.sessionManager.isPersisted() && this.sessionFile
					? attestWorkingSessionJournal(
							this.sessionFile,
							header,
							readonlySessionEntries(this.sessionManager),
							resolveJournalBlobStore(
								this.sessionFile,
								this.sessionManager.getAgentDir(),
								this.sessionManager.getCustomSessionDir(),
							),
							this.sessionManager.getJournalLineDigests(),
						)
					: undefined;
			const state = copyWorkingSession({
				version: 1,
				createdAt: new Date().toISOString(),
				boundary,
				cwd: this._cwd,
				sessionFile: this.sessionFile,
				sessionDir: this.sessionManager.getSessionDir(),
				usesDefaultSessionDir: this.sessionManager.isPersisted()
					? this.sessionManager.usesDefaultSessionDir()
					: undefined,
				header,
				entries: journal ? [] : this.sessionManager.getEntries(),
				journal,
				leafId: this.sessionManager.getLeafId(),
				model: this.model ? { provider: this.model.provider, id: this.model.id } : undefined,
				thinkingLevel: this.thinkingLevel,
				persistent: this.persistent,
				scopedModels: this._scopedModels.map(({ model, thinkingLevel }) => ({
					provider: model.provider,
					id: model.id,
					thinkingLevel,
				})),
				activeTools,
				pendingTools: this._pendingTools(),
				activatedTools: defaultToolDeltas?.activatedTools,
				deactivatedTools:
					defaultToolDeltas?.deactivatedTools ??
					(this._restoredDeactivatedToolNames.size ? [...this._restoredDeactivatedToolNames] : undefined),
				allowedTools: this._allowedToolNames ? [...this._allowedToolNames] : undefined,
				excludedTools: this._excludedToolNames ? [...this._excludedToolNames] : undefined,
				usesDefaultTools: this._usesDefaultTools,
				defaultToolModifiers: this._defaultToolModifiers,
				steering: queues.steering,
				followUp: queues.followUp,
				steeringText: [...this._steeringMessages.values()],
				followUpText: [...this._followUpMessages.values()],
				nextTurn: this._pendingNextTurnMessages,
				pendingCustom: this._pendingCustomMessages,
				compactionInputs:
					this._compactionInputs.length > 0
						? this._compactionInputs.map(({ generation: _generation, preflight: _preflight, ...input }) => input)
						: undefined,
				pendingBash: this._pendingBashMessages,
				steeringMode: this.steeringMode,
				followUpMode: this.followUpMode,
				settings: this.settingsManager.getSettings(),
				settingsLayers: {
					global: this.settingsManager.getGlobalSettings(),
					project: this.settingsManager.getProjectSettings(),
					...(Object.keys(this.settingsManager.getOverrides()).length > 0
						? { overrides: this.settingsManager.getOverrides() }
						: {}),
				},
				prompt: this._currentBaseSystemPromptOptions(),
				runPrompt: this._runSystemPromptOptions,
				flags: [...this._extensionRunner.getFlagValues()],
				launch: {
					agentDir: this.workingSessionLaunch.agentDir,
					...this._resourceLoader.getWorkingSessionResources(),
					trustProject: this.settingsManager.isProjectTrusted(),
					offline: this._modelRuntime.offline,
				},
				mode: this._workingSessionHost
					? { kind: this._workingSessionHost.kind, data: this._workingSessionHost.capture() }
					: this._workingSessionMode,
			});
			if (boundary === "turn") blockers.unshift("Agent continuation remains active");
			request.resolve({
				state,
				boundary,
				blockers,
				sleepReady: blockers.length === 0,
				signal: reservation.signal,
				invalidated: reservation.invalidated,
				assertHeld: () => reservation.assertHeld(),
				release: () => reservation.release(),
			});
			if (boundary === "turn") await this.workingSessionGate.waitForRelease();
		} catch (error) {
			request.reject(error);
			await reservation.release();
		}
	}

	/** SDK startup hydrates pending payloads directly, before session_start. No input replay. */
	restoreWorkingSession(state: WorkingSession): void {
		this.workingSessionGate.beforeMutation();
		this._applyRestoredWorkingSessionMemory(copyWorkingSessionMemory(state));
	}

	private _applyRestoredWorkingSessionMemory(memory: WorkingSessionMemory): void {
		const launch = memory.launch ?? this.workingSessionLaunch;
		if (!this._resourceLoader.getWorkingSessionResources || !launch)
			throw new Error(
				"Native working-session restore requires a persistence-capable ResourceLoader and launch owner",
			);
		this._restoredWorkingSession = true;
		this._warnedUnavailableSavedMcpTools = false;
		for (const queue of [memory.steering, memory.followUp, memory.nextTurn, memory.pendingCustom]) {
			for (const message of queue) {
				if (message.role === "user" || message.role === "custom") message.origin ??= { kind: "unknown" };
			}
		}
		this.agent.restoreQueuedMessages(memory);
		// Snapshot copies have new identities. Bind the display labels to those same queued messages.
		this._steeringMessages = promptLabels(memory.steering, memory.steeringText);
		this._followUpMessages = promptLabels(memory.followUp, memory.followUpText);
		for (const queue of [this._steeringMessages, this._followUpMessages]) {
			for (const message of queue.keys()) this._trackQueuedImages(message);
		}
		this.agent.steeringMode = memory.steeringMode;
		this.agent.followUpMode = memory.followUpMode;
		this._pendingNextTurnMessages = memory.nextTurn;
		this._pendingCustomMessages = memory.pendingCustom;
		this._compactionInputs =
			memory.compactionInputs?.map((input) => {
				if (input.kind === "user") {
					const { options } = input;
					options.origin ??= {
						kind: options.source === "rpc" ? "client" : options.source === "extension" ? "extension" : "unknown",
					};
				} else {
					input.payload.message.origin ??= { kind: "unknown" };
				}
				return { ...input, generation: undefined };
			}) ?? [];
		this._pendingBashMessages = memory.pendingBash;
		this._usesDefaultTools = memory.usesDefaultTools;
		this._defaultToolModifiers = memory.defaultToolModifiers;
		this._setToolFilters(memory.allowedTools, memory.excludedTools);
		this._syncToolRegistry();
		this._restoredDeactivatedToolNames = new Set(memory.deactivatedTools);
		const restoredTools = this._resolveRestoredWorkingSessionTools(memory);
		this._pendingToolNames = new Set(restoredTools);
		this._restoredToolNames = new Set(restoredTools);
		this.agent.state.tools = [];
		this._setActiveTools(restoredTools);
		this._syncPersistentClock();
		this._baseSystemPromptOptions = this._restoreWorkingSessionPrompt(memory.prompt);
		this._runSystemPromptOptions = memory.runPrompt;
		const { extensions, runtime } = this._resourceLoader.getExtensions();
		for (const [name, value] of compatibleFlagValues(memory.flags, registeredFlagTypes(extensions))) {
			runtime.flagValues.set(name, value);
		}
		this.workingSessionLaunch = launch;
		this._workingSessionMode = memory.mode;
	}

	/** Capture explicit session activations and deactivations relative to current default tools. */
	private _computeDefaultToolDeltas(activeTools: readonly string[]): {
		activatedTools: string[];
		deactivatedTools: string[];
	} {
		const defaults = this._getDefaultDeclaredToolNames();
		const defaultSet = new Set(defaults);
		const activeSet = new Set(activeTools);
		const deactivatedTools = new Set(defaults.filter((name) => !activeSet.has(name)));
		// Extensions can activate tools outside the defaults. Keep their deselections across saves too.
		for (const name of this._restoredDeactivatedToolNames) deactivatedTools.add(name);
		return {
			activatedTools: activeTools.filter((name) => !defaultSet.has(name)),
			deactivatedTools: [...deactivatedTools],
		};
	}

	/**
	 * Resolve the tool loadout to restore from a saved working session.
	 * Explicit allowlists (`!usesDefaultTools` or `allowedTools`) restore their saved list verbatim.
	 * Default-tool sessions reconcile current defaults with saved activations, deactivations,
	 * and pending tools. Temporarily unavailable defaults stay selected for recovery.
	 * Surviving tools keep their saved order; newly entering tools are appended.
	 */
	private _resolveRestoredWorkingSessionTools(memory: ReturnType<typeof copyWorkingSessionMemory>): string[] {
		if (!this._usesDefaultTools || this._allowedTools) return [...memory.activeTools, ...memory.pendingTools];
		const currentDefaults = this._getDefaultDeclaredToolNames();
		const deactivated = this._restoredDeactivatedToolNames;
		const activeDefaults = currentDefaults.filter((name) => !deactivated.has(name));
		const temporarilyUnavailable = memory.activeTools.filter((name) => {
			if (deactivated.has(name) || !this._isToolUnavailable(name)) return false;
			const definition = this._toolDefinitions.get(name)?.definition;
			const defaultOnRegistration =
				isMcpToolName(name) || (definition?.exposure === "hidden" && definition.defaultActive !== false);
			return this._isExpectedUnavailableDefaultTool(name, defaultOnRegistration);
		});
		// The snapshot codec requires activation deltas for default-tool sessions without an allowlist.
		const targetOrder = [
			...new Set([...activeDefaults, ...memory.activatedTools!, ...memory.pendingTools, ...temporarilyUnavailable]),
		].filter((name) => this._isAllowedTool(name) && this.settingsManager.getToolExposure(name) !== "hidden");
		const targetSet = new Set(targetOrder);
		const preserved = memory.activeTools.filter((name) => targetSet.has(name));
		return [...new Set([...preserved, ...targetOrder])];
	}

	/** Whether current policy still expects an unavailable tool to be active by default. */
	private _isExpectedUnavailableDefaultTool(name: string, defaultOnRegistration: boolean): boolean {
		if (!this._isAllowedTool(name)) return false;
		const configuredExposure = this.settingsManager.getToolExposure(name);
		if (configuredExposure === "hidden") return false;
		if (this._getDefaultToolNames().includes(name)) return true;
		if (configuredExposure === "deferred" || configuredExposure === "codemode") return false;
		if (!defaultOnRegistration || this._baseToolDefinitions.has(name)) return false;
		return this._enabledByToolModifiers(name);
	}

	/**
	 * Restore saved base prompt options, updating tool selection and metadata only when the
	 * restored loadout differs from what was saved (keeping unchanged restarts byte-identical).
	 */
	private _restoreWorkingSessionPrompt(
		savedPrompt: NormalizedBuildSystemPromptOptions,
	): NormalizedBuildSystemPromptOptions {
		const hiddenNames = [...this._hiddenDeclarations];
		const activeNames = this.getActiveToolNames();
		const savedHidden = savedPrompt.hiddenTools ?? [];
		const sameSelected =
			activeNames.length === savedPrompt.selectedTools.length &&
			activeNames.every((name, index) => name === savedPrompt.selectedTools[index]);
		const sameHidden =
			hiddenNames.length === savedHidden.length && hiddenNames.every((name, index) => name === savedHidden[index]);
		if (sameSelected && sameHidden) return savedPrompt;

		const toolSnippets = { ...savedPrompt.toolSnippets };
		const toolGuidelines = { ...savedPrompt.toolGuidelines };
		for (const name of activeNames) {
			if (toolSnippets[name] === undefined) {
				const snippet = this._toolPromptSnippets.get(name);
				if (snippet) toolSnippets[name] = snippet;
			}
			if (toolGuidelines[name] === undefined) {
				const guidelines = this._toolPromptGuidelines.get(name);
				if (guidelines) toolGuidelines[name] = [...guidelines];
			}
		}
		return {
			...savedPrompt,
			selectedTools: activeNames,
			hiddenTools: hiddenNames,
			toolSnippets,
			toolGuidelines,
		};
	}

	get modelRuntime(): ModelRuntime {
		return this._modelRuntime;
	}

	private async _getRequiredRequestAuth(
		model: Model<any>,
		signal?: AbortSignal,
	): Promise<{
		model: Model<any>;
		apiKey?: string;
		headers?: Record<string, string>;
		env?: Record<string, string>;
	}> {
		let result: AuthResult | undefined;
		try {
			result = await this._modelRuntime.getAuth(model, { signal });
		} catch (error) {
			const cause = error instanceof Error ? error.cause : undefined;
			if (cause instanceof Error && cause.message === "authHeader requires a resolved API key") {
				throw new Error(formatNoApiKeyFoundMessage(model.provider));
			}
			throw error;
		}
		if (result && (result.auth.apiKey || result.auth.headers)) {
			const requestModel = result.auth.baseUrl ? { ...model, baseUrl: result.auth.baseUrl } : model;
			return {
				model: requestModel,
				apiKey: result.auth.apiKey,
				headers: withoutDeletedHeaders(result.auth.headers),
				env: result.env,
			};
		}

		const isOAuth = this._modelRuntime.isUsingOAuth(model.provider);
		if (isOAuth) {
			throw new Error(
				`Authentication failed for "${model.provider}". ` +
					`Credentials may have expired or network is unavailable. ` +
					`Run '/login ${model.provider}' to re-authenticate.`,
			);
		}
		throw new Error(formatNoApiKeyFoundMessage(model.provider));
	}

	private async _getSummarizationRequestAuth(
		selectedModel: Model<any>,
		signal?: AbortSignal,
	): Promise<{
		model: Model<any>;
		apiKey?: string;
		headers?: Record<string, string>;
		env?: Record<string, string>;
		thinkingLevel: ThinkingLevel;
	}> {
		// Route a virtual model first: summaries size their input and output from the model they get.
		const { model, thinkingLevel } = isVirtualModel(selectedModel)
			? await this._modelRuntime.resolveModel(selectedModel, convertToLlm(this.messages), {
					reason: "direct",
					thinkingLevel: this.thinkingLevel,
					signal,
				})
			: { model: selectedModel, thinkingLevel: this.thinkingLevel };
		if (this.agent.streamFunction === streamSimple) {
			return { ...(await this._getRequiredRequestAuth(model, signal)), thinkingLevel };
		}
		if (runtimeStreamFunctions.get(this.agent.streamFunction)?.modelRuntime === this._modelRuntime) {
			return { model, thinkingLevel };
		}

		try {
			const result = await this._modelRuntime.getAuth(model, { signal });
			if (!result) return { model, thinkingLevel };
			const requestModel = result.auth.baseUrl ? { ...model, baseUrl: result.auth.baseUrl } : model;
			return {
				model: requestModel,
				apiKey: result.auth.apiKey,
				headers: withoutDeletedHeaders(result.auth.headers),
				env: result.env,
				thinkingLevel,
			};
		} catch (error) {
			if (signal?.aborted) throw error;
			return { model, thinkingLevel };
		}
	}

	/**
	 * The model whose limits apply to `message`, or undefined when the message came from another
	 * model. Under a virtual selection, that is the physical model that produced it.
	 */
	private _modelForMessage(message: AssistantMessage, completedModel?: Model<Api>): Model<Api> | undefined {
		const selected: Model<Api> | undefined = this.model;
		const virtual = selected !== undefined && isVirtualModel(selected);
		const model =
			completedModel ?? (virtual ? this._modelRuntime.getPhysicalModel(message.provider, message.model) : selected);
		if (message.contextModel && model) {
			const target = completedModel ?? this._limitsModel(model) ?? model;
			return matchesContextModel(message, target) ? target : undefined;
		}
		if (model?.provider === message.provider && model.id === message.model) return model;
		return virtual ? this._modelRuntime.getPhysicalModel(message.provider, message.model) : undefined;
	}

	/** Record the live model and thinking level on the current branch, so a resume restores them. */
	private _recordSelection(): void {
		const branch = activeSessionBranch(this.sessionManager).path;
		this._recordModelSelection(branch);
		this._recordThinkingLevel(branch);
	}

	/**
	 * Record the model on the current branch when the branch implies another one. Tree navigation
	 * can leave the latest `model_change` on another branch; responses cannot record a virtual
	 * selection because they name physical models. Responses do record a physical selection unless
	 * the branch holds a virtual one; checking a physical selection against responses would record
	 * it on every prompt while `prepareRequest` redirects to another model.
	 */
	private _recordModelSelection(branch: readonly SessionEntry[]): void {
		const model = this.model;
		if (!model) return;
		const getModel = (provider: string, modelId: string) => this._modelRuntime.getModel(provider, modelId);
		const recorded = getBranchSelection(branch, getModel);
		if (!recorded || (recorded.provider === model.provider && recorded.modelId === model.id)) return;
		const recordedModel = getModel(recorded.provider, recorded.modelId);
		if (!isVirtualModel(model) && !(recordedModel && isVirtualModel(recordedModel))) return;
		this.sessionManager.appendModelChange(model.provider, model.id);
	}

	/**
	 * Record the thinking level on the current branch when the branch implies another one (#11451).
	 * Tree navigation can leave the latest `thinking_level_change` on another branch. The recorded
	 * level is compared after clamping to the current model, so a level clamped on resume (e.g.
	 * `xhigh` running as `high`) is not recorded over the requested one.
	 */
	private _recordThinkingLevel(branch: readonly SessionEntry[]): void {
		const recorded = branch.findLast((entry) => entry.type === "thinking_level_change");
		if (!recorded) return;
		const recordedLevel = recorded.thinkingLevel as ThinkingLevel;
		const availableLevels = this.getAvailableThinkingLevels();
		const effective = availableLevels.includes(recordedLevel)
			? recordedLevel
			: this._clampThinkingLevel(recordedLevel, availableLevels);
		if (effective === this.thinkingLevel) return;
		this.sessionManager.appendThinkingLevelChange(this.thinkingLevel);
	}

	/** The model whose limits apply to the conversation. */
	private _limitsModel(
		model = this._requestModel?.catalog ?? this.routedModel?.model ?? this.model,
	): Model<Api> | undefined {
		return model && (runtimeStreamFunctions.get(this.agent.streamFunction)?.googleApi.current(model) ?? model);
	}

	private _refreshGoogleApi(model: Model<Api>, signal?: AbortSignal): Promise<void> | undefined {
		return runtimeStreamFunctions.get(this.agent.streamFunction)?.googleApi.refresh(model, signal);
	}

	/**
	 * Install tool hooks once on the Agent instance.
	 *
	 * The callbacks read `this._extensionRunner` at execution time, so extension reload swaps in the
	 * new runner without reinstalling hooks. Extension-specific tool wrappers are still used to adapt
	 * registered tool execution to the extension context. Tool call and tool result interception now
	 * happens here instead of in wrappers.
	 */
	private _installAgentToolHooks(): void {
		this.agent.missingToolError = (call) => this._directCallError(call.name);
		this.agent.beforeToolCall = (context, signal) => this._beforeToolCall(context, signal);
		this.agent.afterToolCall = (context, signal) => this._afterToolCall(context, signal);
	}

	/** Explain a missing model call without activating tools or changing the executing batch. */
	private _directCallError(name: string): string | undefined {
		const exposure = this._getToolExposure(name);
		if (exposure === "hidden" || this._loadoutHiddenDeclarations.has(name)) return undefined;

		// Use the published loadout without flushing pending registrations, with the original tool descriptions.
		const tools = this.agent.state.tools.flatMap((tool) => this._toolRegistry.get(tool.name) ?? []);
		const target = this._toolDefinitions.get(name)?.definition;
		const search = this._toolDefinitions.get("tool_search")?.definition;
		const canSearch =
			target &&
			search?.reachesTools &&
			!this._hiddenDeclarationsRaw.has("tool_search") &&
			tools.some((tool) => tool.name === "tool_search") &&
			(exposure === "deferred" || exposure === "codemode") &&
			allowsModelCaller(target.callers, exposure) &&
			isMcpInputSchemaDeclarable(target.parameters);
		let loadout: ToolLoadout | undefined;
		for (const tool of tools) {
			if (this._hiddenDeclarationsRaw.has(tool.name)) continue;
			const entry = this._toolDefinitions.get(tool.name);
			if (!entry) continue;
			const hook = entry.definition.directCallError;
			// Prefer a search that can load the tool over the built-in script hint, in either declaration order.
			if (!hook || (canSearch && hook === codemodeDirectCallError)) continue;
			loadout ??= this._toolLoadout(tools);
			try {
				const error = hook(name, loadout);
				if (error !== undefined) return error;
			} catch (error) {
				this._extensionRunner.emitError({
					extensionPath: entry.sourceInfo.path,
					event: "direct_call_error",
					error: error instanceof Error ? error.message : String(error),
					stack: error instanceof Error ? error.stack : undefined,
				});
			}
		}
		if (tools.some((tool) => tool.name === name)) {
			return `Tool ${name} is already loaded and will be available on your next turn. Call it directly on your next turn instead of searching again.`;
		}
		if (canSearch) {
			// A replacement gateway can declare a different input schema.
			const { properties } = search.parameters as { properties?: Record<string, unknown> };
			const hint = Object.hasOwn(properties ?? {}, "query")
				? `Call ${toolSearchRetry(name)} to load it or get its codemode declaration.`
				: "Use `tool_search` to load it before calling it directly.";
			return `Tool ${name} is deferred and not loaded yet. ${hint}`;
		}
		return undefined;
	}

	private _instructionTargets(parentToolCallId?: string): InstructionTargets {
		const owner =
			parentToolCallId === undefined ? undefined : this._nestedToolCalls?.backgroundOwner(parentToolCallId);
		return owner === undefined ? this._instructionDirs : this._backgroundRuns.get(owner)!.instructionDirs;
	}

	private _pendingInstructions(directories: ScopedContextTargets, before?: AssistantMessage): CustomMessage[] {
		if (!directories.size) return [];
		const messages =
			!before && this._pendingCustomMessages.length
				? [...this.state.messages, ...this._pendingCustomMessages]
				: this.state.messages;
		// A restored prompt can intentionally predate the loader's current disk inventory.
		const prompt = this._runSystemPromptOptions ?? this._baseSystemPromptOptions;
		return scopedInstructionMessages(this._resourceLoader, prompt, directories, messages, before);
	}

	/** `tool_call` handlers. `parentToolCallId` is set for calls another tool made. */
	private async _beforeToolCall(
		{ toolCall, args, assistantMessage }: BeforeToolCallContext,
		signal?: AbortSignal,
		parentToolCallId?: string,
	): Promise<BeforeToolCallResult | undefined> {
		const runner = this._extensionRunner;
		try {
			const decision = runner.hasHandlers("tool_call")
				? await runner.emitToolCall(
						{
							type: "tool_call",
							toolName: toolCall.name,
							toolCallId: toolCall.id,
							...(parentToolCallId ? { parentToolCallId } : {}),
							input: args as Record<string, unknown>,
						},
						signal,
					)
				: undefined;
			if (decision?.block || !this._resourceLoader.loadScopedContextFiles) return decision;
			const edits = this._toolDefinitions.get(toolCall.name)?.definition.getLocalEditTargets?.(args);
			if (!edits) return decision;
			const targets = this._instructionTargets(parentToolCallId).edit(edits.paths, this.executionCwd, edits.preview);
			// The model hasn't seen other results from this batch, even if an earlier call already read the file.
			if (
				this._pendingInstructions(targets, assistantMessage).some(
					(message) => !isCompactInstructionBinding(message),
				)
			) {
				return {
					block: true,
					reason:
						"No files changed. Review the new directory instructions supplied with this turn, then retry the edit if it still applies.",
				};
			}
			return decision;
		} catch (err) {
			if (err instanceof Error) {
				throw err;
			}
			throw new Error(`Extension failed, blocking execution: ${String(err)}`);
		}
	}

	/** `tool_result` handlers and image normalization. `parentToolCallId` is set for calls another tool made. */
	private async _afterToolCall(
		{ toolCall, args, result, isError }: AfterToolCallContext,
		signal?: AbortSignal,
		parentToolCallId?: string,
	): Promise<AfterToolCallResult | undefined> {
		const runner = this._extensionRunner;
		const hookResult = runner.hasHandlers("tool_result")
			? await runner.emitToolResult(
					{
						type: "tool_result",
						toolName: toolCall.name,
						toolCallId: toolCall.id,
						...(parentToolCallId ? { parentToolCallId } : {}),
						input: args as Record<string, unknown>,
						content: result.content,
						details: result.details,
						...(result.structuredContent === undefined ? {} : { structuredContent: result.structuredContent }),
						isError,
						usage: result.usage,
					},
					signal,
				)
			: undefined;

		const content = hookResult?.content ?? result.content ?? [];
		let details: unknown = hookResult?.details ?? result.details;
		if (
			!(hookResult?.isError ?? isError) &&
			this._resourceLoader.loadScopedContextFiles &&
			!this._baseToolsOverride
		) {
			const entry = this._toolDefinitions.get(toolCall.name);
			const target =
				toolCall.name === "change_dir"
					? { directory: this.executionCwd }
					: entry?.sourceInfo.source === "builtin"
						? discoveryTarget(toolCall.name, args, result.details, this._cwd)
						: undefined;
			if (target) {
				const targets = this._instructionTargets(parentToolCallId);
				targets.discover(target.directory, this.executionCwd);
				if (parentToolCallId === undefined && content.length === 1 && content[0].type === "text") {
					details = targets.readDetails(this._resourceLoader, target, content[0].text, details);
				}
			}
		}
		// Runs after the extension hook so images injected or replaced by extensions are normalized too.
		const normalizedContent = await this._normalizeImages(content);

		if (!hookResult && normalizedContent === content && details === result.details) {
			return undefined;
		}

		// The hook result already dropped structured content that replaced content no longer matches.
		return {
			content: normalizedContent,
			details,
			structuredContent: hookResult ? hookResult.structuredContent : result.structuredContent,
			isError: hookResult?.isError ?? isError,
			usage: hookResult?.usage,
		};
	}

	/**
	 * Run a call that the tool call `parentToolCallId` made through `ctx.executeTool()`. It goes
	 * through the agent's tool pipeline with the session's hooks, against the callable tools.
	 */
	private async _executeNestedToolCall(
		parentToolCallId: string,
		name: string,
		args: unknown,
		options: ExecuteToolOptions,
	): Promise<AgentToolCallOutcome> {
		// A background run's calls can arrive while a save holds the session. Wait for the hold to end
		// instead of invalidating it; the run's signal must still break the wait.
		if (this._nestedToolCalls?.isDetached(parentToolCallId)) {
			await this._waitForWorkingSessionRelease(options.signal);
		}
		return this.workingSessionGate.run(async () => {
			this._nestedToolCalls ??= this._createNestedToolCallRunner();
			return this._nestedToolCalls.execute(parentToolCallId, name, args, options);
		});
	}

	private _createNestedToolCallRunner(): NestedToolCallRunner {
		return new NestedToolCallRunner({
			getTools: () => this._getCallableTools(),
			isSequential: () => this.agent.toolExecution === "sequential",
			runToolCall: (toolCall, parentId, signal, onUpdate) => {
				// A background run keeps the assistant message that issued its launching call.
				const owner = this._nestedToolCalls?.backgroundOwner(parentId);
				const assistantMessage =
					(owner === undefined ? undefined : this._backgroundRuns.get(owner)?.originAssistant) ??
					this._findLastAssistantMessage();
				if (!assistantMessage) {
					return Promise.resolve({
						toolCall,
						result: {
							content: [{ type: "text", text: "No assistant message issued this call" }],
							details: {},
						},
						isError: true,
					});
				}
				return runToolCall(toolCall, {
					tools: this._getCallableTools(),
					assistantMessage,
					context: { messages: this.agent.state.messages, tools: this.state.tools },
					beforeToolCall: (context, callSignal) => this._beforeToolCall(context, callSignal, parentId),
					afterToolCall: (context, callSignal) => this._afterToolCall(context, callSignal, parentId),
					signal,
					onUpdate,
				});
			},
			emit: async (event) => {
				await this._extensionRunner.emit(event);
				this._emit(event);
			},
		});
	}

	/** The image normalization every tool result gets, with the model's resize policy and the image setting. */
	private async _normalizeImages(content: InputContent[]): Promise<InputContent[]> {
		const resizeOptions = this._limitsModel()?.inputLimits?.images?.resize;
		return normalizeToolResultImages(content, {
			autoResizeImages: this.settingsManager.getImageAutoResize(),
			...(resizeOptions ? { resizeOptions } : {}),
		});
	}

	/** Wait out a save hold without invalidating it; the call's own abort ends the wait. */
	private async _waitForWorkingSessionRelease(signal: AbortSignal | undefined): Promise<void> {
		while (this.workingSessionGate.reserved) {
			await new Promise<void>((resolve, reject) => {
				if (signal?.aborted) {
					reject(signal.reason);
					return;
				}
				const onAbort = () => reject(signal?.reason ?? new Error("Nested call aborted"));
				signal?.addEventListener("abort", onAbort, { once: true });
				void this.workingSessionGate.waitForRelease().then(() => {
					signal?.removeEventListener("abort", onAbort);
					resolve();
				});
			});
		}
	}

	private _startBackgroundToolRun(
		callerId: string,
		customType: string,
		work: (signal: AbortSignal) => Promise<BackgroundToolResult<unknown>>,
	): string {
		const originAssistant = this._findAssistantForToolCall(callerId);
		// The call must still be running: a context retained after it returned would start a run whose
		// receipt can never arrive, and that run would hold back every later completion.
		if (!this.agent.state.pendingToolCalls.has(callerId) || !originAssistant) {
			throw new Error(
				"runInBackground() is only available to the model-issued tool call that is running; nested tool calls cannot start a background run",
			);
		}
		if (this._backgroundRuns.has(callerId)) throw new Error(`Background run ${callerId} is already active`);
		const settled = Promise.withResolvers<void>();
		const run: BackgroundToolRun = {
			runId: callerId,
			customType,
			controller: new AbortController(),
			originAssistant,
			instructionDirs: new InstructionTargets(),
			receiptReady: false,
			settled: settled.promise,
			state: { status: "running" },
		};
		this._backgroundRuns.set(callerId, run);
		// Take the record before the work starts, so the launching tool result never takes a partial one.
		this._nestedToolCalls ??= this._createNestedToolCallRunner();
		this._nestedToolCalls.detach(callerId);
		void (async () => {
			try {
				await this._settleBackgroundRun(run, work);
			} catch (error) {
				this._reportBackgroundRunError(run, error);
			} finally {
				settled.resolve();
			}
		})();
		return callerId;
	}

	private async _settleBackgroundRun(
		run: BackgroundToolRun,
		work: (signal: AbortSignal) => Promise<BackgroundToolResult<unknown>>,
	): Promise<void> {
		let result: BackgroundToolResult<unknown>;
		try {
			result = await work(run.controller.signal);
		} catch (error) {
			result = {
				content: [
					{
						type: "text",
						text: `Background run failed: ${error instanceof Error ? error.message : String(error)}`,
					},
				],
				details: undefined,
				isError: true,
			};
		}
		// Taken once: a nested call that ignores the abort cannot change the record afterwards.
		const nested = this._nestedToolCalls?.takeDetached(run.runId);
		const content = await this._normalizeImages(result.content);
		run.state = { status: "settled", result: { ...result, content }, nested, due: "commit" };
		this._flushBackgroundRuns();
	}

	/** The assistant message whose tool call has `toolCallId`, which rejects nested callers. */
	private _findAssistantForToolCall(toolCallId: string): AssistantMessage | undefined {
		const messages = this.agent.state.messages;
		for (let i = messages.length - 1; i >= 0; i--) {
			const message = messages[i];
			if (message.role !== "assistant") continue;
			if (message.content.some((block) => block.type === "toolCall" && block.id === toolCallId)) return message;
		}
		return undefined;
	}

	private async _cancelBackgroundRuns(reason: string): Promise<void> {
		if (this._backgroundRuns.size === 0) return;
		await this._stopBackgroundRuns([...this._backgroundRuns.values()], reason);
		while (this._backgroundDelivery) await this._backgroundDelivery;
	}

	/** Abort `runs` and wait until their work has ended. The flush then drops each without a commit or a message. */
	private async _stopBackgroundRuns(runs: BackgroundToolRun[], reason: string): Promise<void> {
		this._abortBackgroundRuns(reason, runs);
		await Promise.all(runs.map((run) => run.settled));
		// Usage already known is still owed to the session; nothing is committed or delivered. A save
		// hold parks the write instead of being invalidated, and its release runs the same accounting.
		this._flushBackgroundRuns();
	}

	private _abortBackgroundRuns(
		reason: string,
		runs: Iterable<BackgroundToolRun> = this._backgroundRuns.values(),
	): void {
		for (const run of runs) run.controller.abort(new Error(reason));
	}

	private _flushBackgroundRuns(): void {
		if (this._backgroundDelivery) {
			this._backgroundDeliveryRequested = true;
			return;
		}
		this._backgroundDelivery = (async () => {
			try {
				do {
					this._backgroundDeliveryRequested = false;
				} while (await this._advanceNextBackgroundRun());
			} finally {
				this._backgroundDelivery = undefined;
				if (this._backgroundDeliveryRequested) this._flushBackgroundRuns();
			}
		})();
	}

	private get _backgroundDeliveryPaused(): boolean {
		return this.workingSessionGate.reserved || this._startingManualCompactions > 0 || this.isCompacting;
	}

	/** Advance one ready run, retaining usage even when cancelled; false when nothing can advance. */
	private async _advanceNextBackgroundRun(): Promise<boolean> {
		if (this._backgroundDeliveryPaused) return false;
		const run = [...this._backgroundRuns.values()].find(
			(candidate) =>
				candidate.state.status === "settled" && (candidate.controller.signal.aborted || candidate.receiptReady),
		);
		if (!run || run.state.status !== "settled") return false;
		const state = run.state;
		try {
			if (state.due === "commit") {
				if (!this._disposed && !run.controller.signal.aborted) {
					const updated = state.result.commit?.();
					if (updated) {
						const content = await this._normalizeImages(updated.content);
						state.result = { ...state.result, ...updated, content };
					}
				}
				state.due = "usage";
			}
			if (state.due === "usage") this._recordBackgroundRunUsage(run, state);
			if (this._disposed || run.controller.signal.aborted) {
				this._backgroundRuns.delete(run.runId);
				return true;
			}
			for (const message of this._pendingInstructions(run.instructionDirs)) {
				await this.sendCustomMessage(message, { triggerTurn: false });
				if (this._disposed || run.controller.signal.aborted) {
					this._backgroundRuns.delete(run.runId);
					return true;
				}
			}
			if (this._backgroundDeliveryPaused) return false;
			const completion: CustomMessage<BackgroundToolMessageDetails> = {
				role: "custom",
				timestamp: Date.now(),
				customType: run.customType,
				origin: { kind: "job" },
				content: [
					{
						type: "text",
						text: `Background run ${run.runId} ${state.result.isError ? "failed" : "completed"}.\n`,
					},
					...state.result.content,
				],
				display: true,
				details: {
					runId: run.runId,
					isError: state.result.isError === true,
					...(state.nested?.calls ? { nestedCalls: state.nested.calls } : {}),
					...(state.result.details === undefined ? {} : { resultDetails: state.result.details }),
				},
			};
			// The gate enters synchronously: delivery steers, defers while settling or marks a
			// foreground run active before we unlist the work. Never join that run here: its
			// settled handlers can themselves cancel background work.
			void this.workingSessionGate
				.run(() => this._deliverCustomMessage(this._extensionRunner, completion, { triggerTurn: true }))
				.catch((error) => this._reportBackgroundRunError(run, error));
			this._backgroundRuns.delete(run.runId);
			return true;
		} catch (error) {
			// A hold that started after the checks leaves the remaining steps for a later pass.
			if (this.workingSessionGate.reserved) return false;
			this._reportBackgroundRunError(run, error);
			this._backgroundRuns.delete(run.runId);
			return false;
		}
	}

	/** Record a settled run's descendant and model usage once; the step advances only after the write. */
	private _recordBackgroundRunUsage(
		run: BackgroundToolRun,
		state: Extract<BackgroundToolRunState, { status: "settled" }>,
	): void {
		const nestedUsage = state.nested?.usage;
		const modelUsage = state.result.usage;
		const usage = nestedUsage && modelUsage ? combineUsage(nestedUsage, modelUsage) : (nestedUsage ?? modelUsage);
		if (usage) {
			const entry = this.sessionManager.appendUsage(run.customType, "", "", usage, `background ${run.runId}`);
			this._emit({ type: "entry_appended", entry });
		}
		state.due = "message";
	}

	private _reportBackgroundRunError(run: BackgroundToolRun, error: unknown): void {
		this._extensionRunner.emitError({
			extensionPath: "<runtime>",
			event: "background_run",
			error: `Background run ${run.runId} failed: ${error instanceof Error ? error.message : String(error)}`,
			stack: error instanceof Error ? error.stack : undefined,
		});
	}

	private _resolveBackgroundReceipt(toolCallId: string): void {
		const run = this._backgroundRuns.get(toolCallId);
		if (!run) return;
		run.receiptReady = true;
		this._flushBackgroundRuns();
	}

	/**
	 * Before the agent loop declares changes, a restored loadout can already differ
	 * from the last attempted request. Preview that delta for accounting only.
	 */
	private _withPendingToolChanges(
		projection: ReadonlySessionProjection,
		model?: Model<Api>,
	): ReadonlySessionProjection {
		if (getContextToolSupport(model) === undefined) return projection;
		const { messages } = projection;
		if (!messages.some((message) => message.role === "system" && (message.toolsAdded || message.toolsRemoved))) {
			return projection;
		}
		const changes = getToolStateChanges(getCurrentTools(messages), this.state.tools);
		if (!changes.toolsAdded.length && !changes.toolsRemoved.length) return projection;
		return { ...projection, messages: [...messages, { role: "system", content: "", timestamp: 0, ...changes }] };
	}

	private _exceedsCompactionThreshold(
		model: Model<Api>,
		projection: Pick<ReadonlySessionProjection, "messages">,
	): boolean {
		if (model.contextWindow <= 0) return false;
		return shouldCompact(
			estimateProjectedContextTokens(projection, this._hiddenDeclarations, model).tokens,
			model.contextWindow,
			this.settingsManager.getCompactionSettings(model),
		);
	}

	private async _compactBeforeNextAssistantResponse(context: AgentContext): Promise<AgentContext> {
		if (this.agent.signal?.aborted) return context;
		if (this.model && usesGoogleApiSelection(this.model)) await this._refreshGoogleApi(this.model, this.agent.signal);
		const projection = this.sessionManager.buildSessionProjection();
		// Check attachments after scoped instructions, steering and routing have settled in prepareRequest.
		const model = this._limitsModel(this.model);
		if (
			this.agent.signal?.aborted ||
			!model ||
			isVirtualModel(model) ||
			pendingMediaTurn(projection, model, this._hiddenDeclarations) ||
			!this._exceedsCompactionThreshold(model, projection)
		) {
			return { ...context, messages: projection.messages };
		}
		await this._runAutoCompaction("threshold", false);
		return { ...context, messages: this.sessionManager.buildSessionProjection().messages };
	}

	private _installAgentRequestProjection(): void {
		const previousPrepareRequest = this.agent.prepareRequest;
		this.agent.prepareRequest = async (request, signal) => {
			this._requestModel = undefined;
			this._requestHiddenDeclarations = undefined;
			const selection = this.model;
			const selectedTarget = selection && this._limitsModel(selection);
			const selectedBudget = selectedTarget && contextBudgetSnapshot(selectedTarget);
			const failed = this._failedResponse;
			this._failedResponse = undefined;
			// Retries and queued continuations also prepare a request, but skip prepareNextTurn.
			const run = this._runSystemPromptOptions;
			if (
				run &&
				DefaultResourceLoader.refreshGlobalContext(
					this._resourceLoader,
					this._baseSystemPromptOptions,
					run,
					this._runContextFilesReplaced,
				)
			) {
				const update = buildSystemPromptUpdate(getCurrentSystemMessage(this.state.messages)?.sections ?? {}, run);
				if (update) this._appendRequestSystemUpdate(update);
			}
			const prepare = async (projected?: SessionProjection) => {
				let projection = projected;
				// A restored selection or active worktree scope can outlive its instructions across compaction, including a retained-tail cut.
				if (this._resourceLoader.loadScopedContextFiles) {
					const targets = restoredInstructionTargets(
						this.sessionManager.getBranch({ images: "defer" }),
						this._cwd,
						this.executionCwd,
					);
					for (const message of this._pendingInstructions(targets)) {
						this._appendCustomMessage(message);
						projection = undefined;
					}
				}
				projection ??= this.sessionManager.buildSessionProjection();
				const context = {
					...request.context,
					messages: previousPrepareRequest ? projection.messages.slice() : projection.messages,
					// Messages declare the provider-visible loadout; context.tools keeps executable implementations.
					tools: this.state.tools.slice(),
				};
				const previous = await previousPrepareRequest?.(
					{
						...request,
						context,
						model: this.agent.state.model,
						thinkingLevel: this.agent.state.thinkingLevel,
					},
					signal,
				);
				return { previous, context: previous?.context ?? context, projection };
			};
			let { previous, context, projection } = await prepare();
			signal?.throwIfAborted();
			let model = previous?.model ?? this.agent.state.model;
			let thinkingLevel = previous?.thinkingLevel ?? this.agent.state.thinkingLevel;
			const prepareView = (route?: ModelRoute) => {
				const prepared = route ? this._projectRoutedModelPrompt(context, model, route.model) : context;
				const { messages } = prepared;
				if (messages === projection.messages) return { prepared, budget: projection };
				const firstChange = messages.findIndex(
					(message, index) => !isDeepStrictEqual(message, projection.messages[index]),
				);
				if (firstChange < 0 && messages.length === projection.messages.length)
					return { prepared, budget: projection };
				// A reply measures its original prefix, not an earlier input rewritten by middleware.
				const budgetMessages =
					firstChange < 0
						? messages
						: messages.map((message, index) =>
								index >= firstChange && message.role === "assistant"
									? withoutContextUsageAnchor(message)
									: message,
							);
				return {
					prepared,
					budget: {
						messages: budgetMessages,
						entries: budgetMessages.map((message) => ({ messages: [message] })),
					},
				};
			};
			type RequestBudget = ReturnType<typeof prepareView>["budget"];
			const tooLarge =
				"Pending media and instructions exceed the fresh context window. Switch to a larger-context model or use /tree to retry with a shorter clip, lower fps or lower resolution.";
			const exceedsFreshMediaWindow = (
				budget: RequestBudget,
				target: Model<Api>,
				steering?: readonly AgentMessage[],
			) => {
				if (target.contextWindow <= 0) return false;
				const media = pendingMediaTurn(budget, target, this._hiddenDeclarations, steering);
				if (!media) return false;
				const { tokens } = estimateProjectedContextTokens(
					steering?.length ? { messages: [...budget.messages, ...steering] } : budget,
					this._hiddenDeclarations,
					target,
				);
				return tokens - (media.tokens - media.knownTokens) > target.contextWindow;
			};
			const selectRequestModel = async (catalog: Model<Api>) => {
				this._requestModel = { catalog, selection };
				// Ordinary turns have already refreshed before checking compaction. A redirect,
				// virtual route, or retry can select a different physical API at this point.
				if ((catalog !== this.model || failed) && usesGoogleApiSelection(catalog)) {
					await this._refreshGoogleApi(catalog, signal);
				}
				return this._limitsModel() ?? catalog;
			};
			const preflight = async (target: Model<Api>, budget: RequestBudget) => {
				if (signal?.aborted || target.contextWindow <= 0 || !this.settingsManager.getCompactionEnabled()) return;
				const pending = pendingMediaTurn(budget, target, this._hiddenDeclarations);
				if (!pending && !isVirtualModel(model)) {
					// A receipt identifies what measured the conversation, not which window was checked.
					// A switch can reprice media or restore thinking covered only by the
					// summary writer, even if the retained reply came from this target.
					const last = projection.messages.findLast((message) => message.role === "assistant");
					const summary = getInitialSystemMessage(projection.messages)?.providerSummary;
					if (
						isDeepStrictEqual(selectedBudget, contextBudgetSnapshot(target)) &&
						(!last || (matchesContextModel(last, target) && (!failed || matchesModel(last, target)))) &&
						(!summary || matchesModel(summary, target))
					) {
						return;
					}
				}
				if (pending && pending.knownTokens > target.contextWindow) throw new Error(tooLarge);
				if (!this._exceedsCompactionThreshold(target, budget)) return;
				await this._runAutoCompaction("threshold", false, target);
				return true;
			};
			const routeState = () =>
				isVirtualModel(model)
					? getVirtualModelState(this.sessionManager.getBranch({ images: "defer" }), model.provider, model.id)
					: undefined;
			let state = routeState();
			const resolveRoute = (userTurn: boolean, messages = context.messages) =>
				this._modelRuntime.resolveModel(model, convertToLlm(messages), {
					reason: failed ? "retry" : userTurn ? "user" : "continuation",
					thinkingLevel,
					signal,
					failed,
					state,
				});
			const userTurn = () => {
				const lastResponse = context.messages.findLastIndex((message) => message.role === "assistant");
				// Only messages the user wrote start a turn; extension messages can follow them.
				return context.messages.slice(lastResponse + 1).some((message) => message.role === "user");
			};
			let route = isVirtualModel(model) ? await resolveRoute(userTurn()) : undefined;
			let target = await selectRequestModel(route?.model ?? model);
			let view = prepareView(route);
			const beforePreflight = this.sessionManager.getLeafId();
			const attemptedCut = await preflight(target, view.budget);
			signal?.throwIfAborted();

			// As in turn preparation, journal a selected batch before awaited projection and routing.
			// Anything queued by those handlers still has access to the final admission slot.
			const staged = this._beforeCompactedRequest ? await this.agent.preparePendingRequestSteering() : [];
			const refreshPreparedRequest = async (staged: readonly AgentMessage[]) => {
				const projected = this.sessionManager.buildSessionProjection();
				const checkpoint = projected.entries[0]?.sourceEntry;
				const committed =
					checkpoint?.type === "compaction" && checkpoint.id !== projection.entries[0]?.sourceEntry.id;
				// Metadata can move the journal leaf even when a cancelled cut leaves the request unchanged.
				if (!committed && isDeepStrictEqual(projection.messages, projected.messages)) return;
				({ previous, context, projection } = await prepare(projected));
				signal?.throwIfAborted();
				const nextModel = previous?.model ?? this.agent.state.model;
				const nextThinking = previous?.thinkingLevel ?? this.agent.state.thinkingLevel;
				const changed = nextModel !== model || nextThinking !== thinkingLevel;
				model = nextModel;
				thinkingLevel = nextThinking;
				if (changed) state = routeState();
				if (changed || (route && staged.some((message) => message.role === "user"))) {
					route = isVirtualModel(model) ? await resolveRoute(userTurn()) : undefined;
					target = await selectRequestModel(route?.model ?? model);
				}
				view = prepareView(route);
			};
			if (beforePreflight !== this.sessionManager.getLeafId()) {
				const initialTarget = target;
				await refreshPreparedRequest(staged);
				if (
					this._beforeCompactedRequest &&
					!signal?.aborted &&
					!isDeepStrictEqual(contextBudgetSnapshot(initialTarget), contextBudgetSnapshot(target)) &&
					this._exceedsCompactionThreshold(target, view.budget)
				) {
					// A different physical window may warrant one more cut, never a loop of retries.
					const beforeRerouteCut = this.sessionManager.getLeafId();
					await this._runAutoCompaction("threshold", false, target);
					if (beforeRerouteCut !== this.sessionManager.getLeafId()) {
						await refreshPreparedRequest([]);
					}
				}
			}

			const handlers = this._beforeCompactedRequest;
			this._beforeCompactedRequest = undefined;
			signal?.throwIfAborted();
			if (handlers?.length) {
				// The prepared transcript declares the actual provider loadout. The tool
				// forecast is only for checks before the loop has declared tool changes.
				const { budget: committed } = view;
				const { reserveTokens } = this.settingsManager.getCompactionSettings(target);
				const hidden = this._hiddenDeclarations;
				for (const handler of handlers) {
					if (signal?.aborted) break;
					const pendingMessages = this.agent.peekPendingRequestInput() ?? [];
					const admissionTarget = target;
					if (exceedsFreshMediaWindow(committed, admissionTarget, pendingMessages)) break;
					handler({
						pendingMessages,
						get remainingTokens() {
							if (admissionTarget.contextWindow <= 0) return undefined;
							const { tokens } = estimateProjectedContextTokens(
								{ messages: [...committed.messages, ...pendingMessages] },
								hidden,
								admissionTarget,
							);
							return Math.max(0, admissionTarget.contextWindow - reserveTokens - tokens);
						},
					});
				}
			}
			// Take the same open slot without yielding after the observers may have queued more.
			const steering = handlers && !signal?.aborted ? await this.agent.admitPendingRequestSteering() : [];
			signal?.throwIfAborted();
			if (steering.length) {
				projection = this.sessionManager.buildSessionProjection();
				// Host middleware already prepared the earlier input. Do not re-route or rerun it
				// after admission; later inputs join its prepared context in order.
				context = {
					...context,
					messages: previous?.context ? [...context.messages, ...steering] : projection.messages,
				};
				view = prepareView(route);
			}
			const { prepared, budget } = view;
			if ((attemptedCut || handlers) && exceedsFreshMediaWindow(budget, target)) {
				throw new Error(tooLarge);
			}
			if (route?.state !== undefined && route.state !== state) {
				const data: VirtualModelStateData = { provider: model.provider, modelId: model.id, state: route.state };
				const entry = this.sessionManager.getEntry(
					this.sessionManager.appendCustomEntry(VIRTUAL_MODEL_STATE_ENTRY, data),
				);
				if (entry) this._emit({ type: "entry_appended", entry });
			}
			return {
				...previous,
				context: prepared,
				model: route?.model ?? model,
				thinkingLevel: route?.thinkingLevel ?? thinkingLevel,
			};
		};
	}

	/**
	 * Project the routed model's identity onto a virtual request's messages without mutating
	 * the saved selection or session journal.
	 */
	private _projectRoutedModelPrompt(
		context: AgentContext,
		selectedModel: Model<Api>,
		routedModel: Model<Api>,
	): AgentContext {
		const options = this._runSystemPromptOptions ?? this._currentBaseSystemPromptOptions();
		if (options.forceSystemPrompt !== undefined) return context;
		const currentSystem = getCurrentSystemMessage(context.messages);
		if (!currentSystem?.sections) return context;
		const selectedSections = buildSystemPromptSections({
			...options,
			model: { id: selectedModel.id, name: selectedModel.name, provider: selectedModel.provider },
		});
		const routedSections = buildSystemPromptSections({
			...options,
			model: { id: routedModel.id, name: routedModel.name, provider: routedModel.provider },
		});
		const modelDiff = diffSystemPromptSections(selectedSections, routedSections);
		if (!modelDiff) return context;

		const hasAssistant = context.messages.some((message) => message.role === "assistant");
		const messages = context.messages.slice();
		if (!hasAssistant) {
			const systemIndex = messages.findLastIndex(
				(message): message is SystemMessage => message.role === "system" && message.sections !== undefined,
			);
			if (systemIndex >= 0) {
				const existing = messages[systemIndex] as SystemMessage;
				const merged: Record<string, string | null> = { ...(existing.sections ?? {}) };
				for (const [key, value] of Object.entries(modelDiff)) {
					if (value === null) delete merged[key];
					else merged[key] = value;
				}
				messages[systemIndex] = { ...existing, sections: merged };
				return { ...context, messages };
			}
		}

		// Mid-conversation: diff against the current projected sections and insert without rewriting earlier turns.
		const targetSections: Record<string, string> = {};
		for (const [key, value] of Object.entries(currentSystem.sections)) {
			if (value !== null) targetSections[key] = value;
		}
		for (const [key, value] of Object.entries(modelDiff)) {
			if (value === null) delete targetSections[key];
			else targetSections[key] = value;
		}
		const effectiveDiff = diffSystemPromptSections(currentSystem.sections, targetSections);
		if (!effectiveDiff) return context;
		const lastNonUserIndex = messages.findLastIndex(
			(message) => message.role === "assistant" || message.role === "toolResult",
		);
		// Insert after any system updates already recorded for the current turn so they cannot overwrite the routed model.
		const lastSystemIndex = messages.findLastIndex((message) => message.role === "system");
		const insertAt = Math.max(lastNonUserIndex + 1, lastSystemIndex + 1);
		const updateMessage: SystemMessage = {
			role: "system",
			content: "",
			sections: effectiveDiff,
			timestamp: Date.now(),
		};
		messages.splice(insertAt, 0, updateMessage);
		return { ...context, messages };
	}

	private async _dispatchTurnEndBoundary(
		message: AssistantMessage,
		toolResults: ToolResultMessage[],
		submittedToolResults?: readonly ToolResultMessage[],
	): Promise<boolean> {
		this._lastActivityOutcome =
			message.stopReason === "aborted" ? "aborted" : message.stopReason === "error" ? "error" : "completed";
		const messageEntryId = this._findPersistedMessageEntryId(message);
		if (!this._extensionRunner.hasHandlers("turn_end")) return false;
		if (!messageEntryId) {
			this._extensionRunner.emitError({
				extensionPath: "<boundary>",
				event: "turn_end",
				error: "turn_end could not resolve the persisted assistant entry ID",
			});
			return false;
		}
		const toolResultEntryIds = toolResults.flatMap((result) => {
			const entryId = this._findPersistedMessageEntryId(result);
			return entryId ? [entryId] : [];
		});
		let submitted = submittedToolResults;
		let shouldContinue: boolean;
		try {
			shouldContinue = await this._dispatchBoundary({
				type: "turn_end",
				turnIndex: this._turnIndex,
				message,
				toolResults,
				messageEntryId,
				toolResultEntryIds,
				outcome: this._lastActivityOutcome,
				acknowledgeFollowUp: (customType, key, toolResultEntryId) => {
					if (!submitted || !key || (message.stopReason !== "stop" && message.stopReason !== "toolUse"))
						return false;
					if (!submitted.some((result) => this.getMessageEntryId(result) === toolResultEntryId)) return false;
					const notice = this.agent
						.getQueuedMessages()
						.followUp.find(
							(item) => item.role === "custom" && item.customType === customType && item.followUpKey === key,
						);
					return notice !== undefined && this.agent.removeFollowUp(notice);
				},
			});
		} finally {
			// A retained event must neither hold the request nor affect a later queue.
			submitted = undefined;
		}
		if (shouldContinue && !this._buildBoundaryContext([], "turn_end").canContinue) {
			this._reportInvalidBoundaryContinuation("turn_end");
			return false;
		}
		return shouldContinue;
	}

	private _installAgentBoundaryHooks(): void {
		const previousFinishTurn = this.agent.finishTurn;
		this.agent.finishTurn = async (turn, signal) => {
			this._boundaryDispatchedMessages.add(turn.message);
			const extensionContinue = await this._dispatchTurnEndBoundary(
				turn.message,
				turn.toolResults,
				turn.submittedToolResults,
			);
			const previousDecision = await previousFinishTurn?.(turn, signal);
			if (previousDecision?.action === "end") return previousDecision;
			if (extensionContinue || previousDecision?.action === "continue") return { action: "continue" };
			return undefined;
		};
	}

	private _installAgentNextTurnRefresh(): void {
		const previousPrepareNextTurnWithContext =
			this.agent.prepareNextTurnWithContext ??
			(this.agent.prepareNextTurn
				? async (_turn: PrepareNextTurnContext, signal?: AbortSignal) => await this.agent.prepareNextTurn?.(signal)
				: undefined);
		this.agent.prepareNextTurnWithContext = async (turn, signal) => {
			const context = await this._compactBeforeNextAssistantResponse(turn.context);
			const previousSnapshot = await previousPrepareNextTurnWithContext?.({ ...turn, context }, signal);
			const nextContext = previousSnapshot?.context ?? context;
			this._syncPersistentClock();
			const baseOptions = this._currentBaseSystemPromptOptions();
			// Readers retained from before_agent_start are bound to this run's options.
			const options = this._runSystemPromptOptions ?? normalizeBuildSystemPromptOptions(baseOptions);
			options.selectedTools = this.getActiveToolNames();
			options.toolSnippets = { ...baseOptions.toolSnippets, ...options.toolSnippets };
			options.toolGuidelines = { ...baseOptions.toolGuidelines, ...options.toolGuidelines };
			const updateMessage = this._preparePromptAndToolLoadout(options, nextContext.messages);
			// Keep session.systemPrompt and ctx.getSystemPrompt() in step with what the provider sees.
			this._runSystemPromptOptions = options;

			return {
				...previousSnapshot,
				context: {
					...nextContext,
					tools: this.state.tools.slice(),
				},
				messages: updateMessage
					? [...(previousSnapshot?.messages ?? []), updateMessage]
					: previousSnapshot?.messages,
				model: this.agent.state.model,
				thinkingLevel: this.agent.state.thinkingLevel,
			};
		};
	}

	// =========================================================================
	// Event Subscription
	// =========================================================================

	private _refreshFinalizedContext(): void {
		const projection = this.sessionManager.buildSessionProjection();
		for (const entry of projection.entries) {
			for (const message of entry.messages) this._entryIdsByMessage.set(message, entry.sourceEntry.id);
		}
		this.agent.state.messages = projection.messages;
		const enabled =
			!!this.model &&
			supportsPersistentMode(this.model) &&
			(this.sessionManager.getPersistent() || this._requiresHostedMode(this.model));
		if (enabled !== this.persistentRequested) {
			this.agent.setPersistent(enabled);
			this._emit({ type: "persistent_changed", enabled });
		}
		this._syncPersistentClock();
	}

	private _applyBoundaryDrafts(
		manager: SessionManager,
		drafts: SessionBoundaryDraft[],
		/** The provider summary block record of the single compaction draft in `drafts`. */
		providerSummary?: CompactionProviderSummary,
		prunedToolNames?: ReadonlySet<string>,
	): SessionEntry[] {
		const appended: SessionEntry[] = [];
		for (const draft of drafts) {
			let entryId: string;
			switch (draft.type) {
				case "custom":
					entryId = manager.appendCustomEntry(draft.customType, draft.data);
					break;
				case "custom_message":
					entryId = manager.appendCustomMessageEntry(
						draft.customType,
						draft.content,
						draft.display,
						draft.details,
						draft.origin,
					);
					break;
				case "context_edit":
					entryId = manager.appendContextEdit(draft.targetId, draft.replacement);
					break;
				case "compaction": {
					const tokensBefore = estimateProjectedContextTokens(
						manager.buildSessionProjection(),
						this._hiddenDeclarations,
						this._limitsModel(),
					).tokens;
					entryId = manager.appendCompaction(
						draft.summary,
						draft.firstKeptEntryId,
						tokensBefore,
						draft.details,
						true,
						withProviderSummaryUsage(draft.usage, providerSummary),
						providerSummary,
						prunedToolNames ?? this._findIdleSearchLoadedTools(draft.firstKeptEntryId, manager),
					);
					break;
				}
			}
			const entry = manager.getEntry(entryId);
			if (entry) appended.push(entry);
		}
		return appended;
	}

	private _createBoundaryPreviewManager(drafts: SessionBoundaryDraft[]): SessionManager {
		const header = this.sessionManager.getHeader();
		if (!header) throw new Error("Session header is missing");
		const manager = SessionManager.inMemory(this._cwd, undefined, [
			header,
			...this.sessionManager.getBranch({ images: "defer" }),
		]);
		this._applyBoundaryDrafts(manager, drafts);
		return manager;
	}

	private _getPendingBoundaryMessages(): AgentMessage[] {
		return [...this.agent.peekQueuedMessages(), ...this._pendingCustomMessages];
	}

	private _buildBoundaryContext(
		drafts: SessionBoundaryDraft[],
		boundary: "turn_end" | "agent_before_settle",
	): BoundaryContextPreview {
		// Empty drafts preview the live session. Projection waits for the first field that needs it.
		const manager = drafts.length === 0 ? this.sessionManager : this._createBoundaryPreviewManager(drafts);
		const pendingCustomContext = this._pendingCustomMessages.length > 0;
		const hasQueuedMessages = this.agent.hasQueuedMessages();
		let projection: SessionProjection | undefined;
		let llmMessages: Message[] | undefined;
		const project = () => {
			projection ??= manager.buildSessionProjection();
			return projection;
		};
		const toLlm = () => {
			llmMessages ??= convertToLlm(project().messages);
			return llmMessages;
		};
		return {
			get contextEntries() {
				return project().entries;
			},
			get contextMessages() {
				return project().messages;
			},
			get llmMessages() {
				return toLlm();
			},
			pendingMessages: this._getPendingBoundaryMessages(),
			get canContinue() {
				if (pendingCustomContext || (boundary === "turn_end" && hasQueuedMessages)) return true;
				const messages = toLlm();
				const finalRole = messages[messages.length - 1]?.role;
				if (finalRole === "assistant") return hasQueuedMessages;
				return messages.some((message) => message.role !== "system");
			},
		};
	}

	private async _dispatchBoundary(event: Parameters<ExtensionRunner["emitBoundary"]>[0]): Promise<boolean> {
		const result = await this._extensionRunner.emitBoundary(event, (entries) =>
			this._buildBoundaryContext(entries, event.type),
		);
		const appended: SessionEntry[] = [];
		// One draft at a time: a block request reads the context that the earlier drafts left.
		for (const draft of result.entries) {
			const providerSummary =
				draft.type === "compaction" && draft.providerSummary
					? await this._requestProviderSummary(draft.providerSummary, draft.firstKeptEntryId, "threshold")
					: undefined;
			const pruned =
				draft.type === "compaction" ? this._findIdleSearchLoadedTools(draft.firstKeptEntryId) : undefined;
			appended.push(...this._applyBoundaryDrafts(this.sessionManager, [draft], providerSummary, pruned));
			if (pruned && pruned.size > 0) this._deactivatePrunedTools(pruned);
		}
		this._refreshFinalizedContext();
		for (const entry of appended) this._emit({ type: "entry_appended", entry });
		return result.continue;
	}

	private _reportInvalidBoundaryContinuation(event: "turn_end" | "agent_before_settle"): void {
		this._extensionRunner.emitError({
			extensionPath: "<boundary>",
			event,
			error: `${event} requested continuation without runnable model context`,
		});
	}

	/** Emit an event to all listeners */
	private _emit(event: AgentSessionEvent): void {
		for (const l of this._eventListeners) {
			this.workingSessionGate.callback(() => l(event));
		}
	}

	private _emitQueueUpdate(preflightResult?: PromptOptions["preflightResult"]): void {
		try {
			this._emit({
				type: "queue_update",
				steering: this.getSteeringMessages(),
				followUp: this.getFollowUpMessages(),
			});
		} finally {
			// The queue already owns this input, even if a notification listener throws.
			preflightResult?.("queued");
		}
	}

	private async _emitSessionCompact(
		id: string,
		fromExtension: boolean,
		reason: "manual" | "threshold" | "overflow",
		willRetry: boolean,
	): Promise<void> {
		const entry = this.sessionManager.getEntry(id);
		if (entry?.type !== "compaction") throw new Error("Completed compaction is missing from the session branch");
		// Publish in journal order. Hooks can append visible entries before compaction_end releases queued prompts.
		this._emit({ type: "entry_appended", entry });
		const canAdmit = reason === "threshold" && this._isAgentRunActive && !this._agentRunAbortRequested;
		if (canAdmit) this._beforeCompactedRequest ??= [];
		const handlers = canAdmit ? this._beforeCompactedRequest : undefined;
		await this._emitWithPendingRequestInput({
			type: "session_compact",
			compactionEntry: entry,
			fromExtension,
			reason,
			willRetry,
			...(handlers ? { beforeRequest: (handler) => handlers.push(handler) } : {}),
		});
	}

	private async _emitWithPendingRequestInput(event: AgentStartEvent | SessionCompactEvent): Promise<void> {
		let agent: Agent | undefined = this.agent;
		try {
			await this._extensionRunner.emit({
				...event,
				get pendingMessages() {
					return agent?.peekPendingRequestInput();
				},
			});
		} finally {
			agent = undefined;
		}
	}

	private async _emitSessionCompactFailed(event: Omit<SessionCompactFailedEvent, "type">): Promise<void> {
		if (this._extensionRunner.hasHandlers("session_compact_failed")) {
			await this._extensionRunner.emit({ type: "session_compact_failed", ...event });
		}
	}

	private _resolveIdleWaitIfIdle(): void {
		for (const [boundary, wait] of this._idleWaits) {
			if (this._isIdleAt(boundary)) {
				this._idleWaits.delete(boundary);
				wait.resolve();
			}
		}
		void this._grantWorkingSession("settled");
	}

	private _observeRunSettled(aborted: boolean): void {
		const lifecycle = this._runLifecycle;
		this._runLifecycle = undefined;
		lifecycle?.settle(aborted);
	}

	private async _emitAgentSettled(): Promise<void> {
		const aborted = this._agentRunAbortRequested;
		const runner = this._extensionRunner;
		const emission = Promise.withResolvers<void>();
		this._settledEmission = emission;
		this._agentRunAbortController = undefined;
		this._beforeCompactedRequest = undefined;
		try {
			this._observeRunSettled(aborted);
			this._flushPendingBashMessages();
			this._flushPendingCustomMessages();
			this._cacheWarmer?.onAgentSettled();
			if (aborted && runner.hasHandlers("agent_settled")) {
				const { steering, followUp } = this.agent.getQueuedMessages();
				const deferredActions = [
					...this._deferredSettledActions,
					...Array.from(this._settledBatches).flatMap(({ actions, next }) => actions.slice(next)),
				];
				const pendingCustomMessages = [
					...[...steering, ...followUp].filter((message) => message.role === "custom"),
					...this._compactionInputs.flatMap((input) => (input.kind === "custom" ? [input.payload.message] : [])),
					...this._pendingNextTurnMessages,
					...deferredActions.flatMap((input) => (input.kind === "custom" ? [input.message] : [])),
				].map(({ customType, details }) => ({ customType, details }));
				await runner.emit({ type: "agent_settled", aborted, pendingCustomMessages });
			} else {
				await runner.emit({ type: "agent_settled", aborted });
			}
			this._emit({ type: "agent_settled", aborted });
		} finally {
			this._settledEmission = undefined;
			emission.resolve();
		}

		const deferred = this._deferredSettledActions.splice(0);
		if (deferred.length > 0) {
			const batch = { actions: deferred, next: 0 };
			this._settledBatches.add(batch);
			try {
				for (const [index, input] of deferred.entries()) {
					// An accepted wake belongs to this session, not its extension generation. Keep
					// it pending through reload so the incoming runner cannot replay it too.
					// A run started by the incoming startup hook must not wait on its own caller.
					const owner = runner === this._extensionRunner ? runner : this._reloadingRunner;
					const reload = owner?.pendingUIReload;
					if (reload) await reload;
					// The action can itself settle a run. A custom send stays pending through media
					// preparation, then its new owner accounts for it.
					const handoff = () => {
						batch.next = index + 1;
					};
					try {
						try {
							if (input.kind === "prompt") handoff();
							this.workingSessionGate.admitTurn(this._extensionRunner);
							if (input.kind === "custom") await input.action(handoff);
							else await input.action();
						} finally {
							handoff();
						}
					} catch (err) {
						if (input.kind === "prompt") input.onError?.(err);
						this._extensionRunner.emitError({
							extensionPath: "<runtime>",
							event: "agent_settled",
							error: err instanceof Error ? err.message : String(err),
							stack: err instanceof Error ? err.stack : undefined,
						});
					}
				}
			} finally {
				this._settledBatches.delete(batch);
				this._resolveIdleWaitIfIdle();
			}
			return;
		}
		this._resolveIdleWaitIfIdle();
	}

	/** Internal handler for agent events - shared by subscribe and reconnect */
	private _handleAgentEvent = async (event: AgentEvent): Promise<void> => {
		const receiptVisibility = this._requestHiddenDeclarations;
		if (event.type === "agent_start") this._journalHeldRuntimeRecord();
		// A failed or cancelled preparation may end the loop without admitting its request.
		if (event.type === "agent_end") this._beforeCompactedRequest = undefined;
		// An abort requested while the run was starting, e.g. during before_agent_start, stops it
		// here. agent_start is awaited before the first request.
		if (event.type === "agent_start" && this._agentRunAbortRequested) this.agent.abort();
		// Record the calls a tool made through ctx.executeTool() and their usage on its result message.
		if (this._nestedToolCalls) {
			if (event.type === "message_start" && event.message.role === "toolResult") {
				const message = event.message;
				const summary = this._nestedToolCalls.takeRecord(message.toolCallId);
				if (summary?.calls) message.nestedCalls = summary.calls;
				if (summary?.usage) {
					message.usage = message.usage ? combineUsage(message.usage, summary.usage) : summary.usage;
				}
			} else if (event.type === "agent_end") {
				this._nestedToolCalls.clear();
			}
		}
		// When a user message starts, check if it's from either queue and remove it BEFORE emitting
		// This ensures the UI sees the updated queue state
		if (event.type === "message_start" && event.message.role === "user") {
			this._overflowRecoveryAttempted = false;
			if (this._steeringMessages.delete(event.message) || this._followUpMessages.delete(event.message)) {
				this._emitQueueUpdate();
			}
			// Live submissions and initial prompts have already been normalized (#11738).
			if (this._queuedImages.delete(event.message) && typeof event.message.content !== "string") {
				event.message.content = await this._normalizePromptImages(event.message.content);
			}
		}

		// Emit to extensions first, then notify public listeners.
		await this._emitExtensionEvent(event);
		this._emit(event.type === "agent_end" ? { ...event, willRetry: this._willRetryAfterAgentEnd(event) } : event);

		// Handle session persistence
		if (event.type === "message_end") {
			let entryId: string | undefined;
			// Check if this is a custom message from extensions
			if (event.message.role === "custom") {
				// Persist as CustomMessageEntry
				entryId = this.sessionManager.appendCustomMessageEntry(
					event.message.customType,
					event.message.content,
					event.message.display,
					event.message.details,
					event.message.origin,
				);
			} else if (
				event.message.role === "system" ||
				event.message.role === "user" ||
				event.message.role === "assistant" ||
				event.message.role === "toolResult"
			) {
				// Regular LLM message - persist as SessionMessageEntry
				entryId = this.sessionManager.appendMessage(
					event.message,
					event.message.role === "assistant" && getAssistantContextUsageTokens(event.message) > 0
						? receiptVisibility
						: undefined,
				);
			}
			if (entryId) this._entryIdsByMessage.set(event.message, entryId);
			// The receipt is persisted, so a settled background run may now deliver its completion.
			if (event.message.role === "toolResult") this._resolveBackgroundReceipt(event.message.toolCallId);
			// Other message types (bashExecution, compactionSummary, branchSummary) are persisted elsewhere

			if (event.message.role === "assistant") {
				const assistantMsg = event.message as AssistantMessage;
				this._runLifecycle?.recordAssistantResult(assistantMsg);
				const thread = assistantMsg.googleInteractionsReplay?.thread;
				if (
					thread &&
					this.sessionManager.isPersisted() &&
					(assistantMsg.stopReason === "stop" || assistantMsg.stopReason === "toolUse")
				) {
					this._modelRuntime.video.files.retain(thread);
				}
				const completed = this._requestModel;
				this._lastAssistantResponse = {
					message: assistantMsg,
					model: completed && this._limitsModel(completed.catalog),
					selection: completed?.selection,
				};
				if (assistantMsg.stopReason !== "error" && assistantMsg.stopReason !== "aborted") {
					this._requestModel = undefined;
				}
				const request = this._openAIRequest;
				this._openAIRequest = undefined;
				// Enabling during a fixed first reply can change the clock route once that reply lands.
				if (this.persistent && (request || !assistantMsg.persistent)) this._syncPersistentClock();
				if (assistantMsg.stopReason !== "error" && assistantMsg.stopReason !== "length") {
					this._overflowRecoveryAttempted = false;
				}

				// Reset retry counter immediately on successful assistant response
				// This prevents accumulation across multiple LLM calls within a turn
				if (assistantMsg.stopReason === "aborted") {
					this._finishCancelledRetry();
				} else if (assistantMsg.stopReason === "length" && isPersistentDeadlineExceeded(assistantMsg)) {
					if (this._retryAttempt > 0) {
						this._emitRetryEnded("failed", formatTruncatedResponseNotice(assistantMsg));
					}
				} else if (
					assistantMsg.stopReason !== "error" &&
					assistantMsg.stopReason !== "length" &&
					this._retryAttempt > 0
				) {
					this._emitRetryEnded("recovered");
				}
			}
		}

		// A turn ends after its assistant message and every tool result has been appended,
		// so this is the first point in the run where a context-only custom message can be
		// inserted without landing between a tool call and its result. Flushing after the
		// extension and listener dispatch above also picks up messages that turn_end
		// handlers queued.
		if (event.type === "turn_end") {
			// All direct and nested results have landed. Boundary extensions may already have rolled the context.
			this._pendingCustomMessages.push(...this._pendingInstructions(this._instructionDirs));
			this._instructionDirs.clear();
			this._flushPendingCustomMessages();
		}
		if (event.type === "agent_end") this._instructionDirs.clear();
	};

	private _willRetryAfterAgentEnd(event: Extract<AgentEvent, { type: "agent_end" }>): boolean {
		if (this._agentRunAbortRequested) return false;
		const settings = this.settingsManager.getRetrySettings();
		if (!settings.enabled || this._retryAttempt >= settings.maxRetries) {
			return false;
		}

		for (let i = event.messages.length - 1; i >= 0; i--) {
			const message = event.messages[i];
			if (message.role === "assistant") {
				return this._isRetryableError(message as AssistantMessage);
			}
		}
		return false;
	}

	private _findPersistedMessageEntryId(message: AgentMessage): string | undefined {
		const mapped = this.getMessageEntryId(message);
		if (mapped) return mapped;
		for (const entry of this.sessionManager.getBranch({ images: "defer" }).reverse()) {
			if (entry.type === "message" && entry.message === message) return entry.id;
		}

		const messageIndex = this.agent.state.messages.indexOf(message);
		if (messageIndex < 0) return undefined;
		const projection = this.sessionManager.buildSessionProjection();
		let projectedIndex = 0;
		for (const entry of projection.entries) {
			for (let i = 0; i < entry.messages.length; i++) {
				if (projectedIndex === messageIndex) {
					this._entryIdsByMessage.set(message, entry.sourceEntry.id);
					return entry.sourceEntry.id;
				}
				projectedIndex++;
			}
		}
		return undefined;
	}

	/**
	 * Persistently omit a failed attempt and its tool results from model context. Results are
	 * found in the projected context, so the pair stays together whether the attempt comes from
	 * the current run or a resumed session. An unpaired result fails the next request (#11227).
	 */
	private _omitRecoveryAttempt(message: AssistantMessage): void {
		const toolCallIds = new Set(message.content.flatMap((block) => (block.type === "toolCall" ? [block.id] : [])));
		// A context edit replaces the projected copy, so match it by source entry as well.
		const entryId = this._findPersistedMessageEntryId(message);
		const messages = this.agent.state.messages;
		const index = messages.findIndex(
			(m) => m === message || (entryId !== undefined && this._entryIdsByMessage.get(m) === entryId),
		);
		const toolResults: AgentMessage[] = [];
		for (const m of index < 0 ? [] : messages.slice(index + 1)) {
			if (m.role === "assistant") break;
			if (m.role === "toolResult" && toolCallIds.has(m.toolCallId)) toolResults.push(m);
		}
		const targets = [message, ...toolResults];
		const targetIds = targets.map((target) => this._findPersistedMessageEntryId(target));
		const unresolvedProjectedTarget = targets.some(
			(target, index) => targetIds[index] === undefined && this.agent.state.messages.includes(target),
		);
		if (unresolvedProjectedTarget) {
			throw new Error("Cannot persist recovery omission because a projected message has no source entry");
		}
		for (const targetId of targetIds) {
			if (!targetId) continue;
			const editId = this.sessionManager.appendContextEdit(targetId, null);
			const entry = this.sessionManager.getEntry(editId);
			if (entry) this._emit({ type: "entry_appended", entry });
		}
		this._refreshFinalizedContext();
	}

	/** Find the last assistant message in agent state (including aborted ones) */
	private _findLastAssistantMessage(): AssistantMessage | undefined {
		const messages = this.agent.state.messages;
		for (let i = messages.length - 1; i >= 0; i--) {
			const msg = messages[i];
			if (msg.role === "assistant") {
				return msg as AssistantMessage;
			}
		}
		return undefined;
	}

	private _replaceMessageInPlace(target: AgentMessage, replacement: AgentMessage): void {
		// Agent-core stores the finalized message object in its state before emitting message_end.
		// SessionManager persistence happens later in _handleAgentEvent() with event.message.
		// Mutating this object in place keeps agent state, later turn/agent events, listeners,
		// and the eventual SessionManager.appendMessage(event.message) persistence in sync.
		if (target === replacement) {
			return;
		}

		const origin = target.role === "user" || target.role === "custom" ? { origin: target.origin } : undefined;
		const targetRecord = target as unknown as Record<string, unknown>;
		for (const key of Object.keys(targetRecord)) {
			delete targetRecord[key];
		}
		Object.assign(targetRecord, replacement, origin);
	}

	/** Emit extension events based on agent events */
	private async _emitExtensionEvent(event: AgentEvent): Promise<void> {
		if (event.type === "agent_start") {
			this._turnIndex = 0;
			await this._emitWithPendingRequestInput({ type: "agent_start" });
		} else if (event.type === "agent_end") {
			await this._extensionRunner.emit({ type: "agent_end", messages: event.messages });
		} else if (event.type === "turn_start") {
			const extensionEvent: TurnStartEvent = {
				type: "turn_start",
				turnIndex: this._turnIndex,
				timestamp: Date.now(),
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "turn_end") {
			if (event.message.role === "assistant" && !this._boundaryDispatchedMessages.delete(event.message)) {
				await this._dispatchTurnEndBoundary(event.message, event.toolResults);
			}
			this._turnIndex++;
		} else if (event.type === "message_start") {
			const extensionEvent: MessageStartEvent = {
				type: "message_start",
				message: event.message,
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "message_update") {
			if (!this._extensionRunner.hasHandlers("message_update", event.assistantMessageEvent.type)) return;
			const extensionEvent: MessageUpdateEvent = {
				type: "message_update",
				message: event.message,
				assistantMessageEvent: event.assistantMessageEvent,
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "message_end") {
			const extensionEvent: MessageEndEvent = {
				type: "message_end",
				message: event.message,
			};
			const replacement = await this._extensionRunner.emitMessageEnd(extensionEvent);
			if (replacement) {
				// Untyped extension handlers can return messages with null/missing content;
				// normalize so it never enters agent state or session history.
				const normalized =
					(replacement.role === "user" ||
						replacement.role === "assistant" ||
						replacement.role === "toolResult" ||
						replacement.role === "custom") &&
					replacement.content == null
						? ({ ...replacement, content: [] } as AgentMessage)
						: replacement;
				this._replaceMessageInPlace(event.message, normalized);
			}
		} else if (event.type === "tool_execution_start") {
			const extensionEvent: ToolExecutionStartEvent = {
				type: "tool_execution_start",
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				args: event.args,
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "tool_execution_update") {
			const extensionEvent: ToolExecutionUpdateEvent = {
				type: "tool_execution_update",
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				args: event.args,
				partialResult: event.partialResult,
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "tool_execution_end") {
			const extensionEvent: ToolExecutionEndEvent = {
				type: "tool_execution_end",
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				result: event.result,
				isError: event.isError,
				...(event.durationMs === undefined ? {} : { durationMs: event.durationMs }),
			};
			await this._extensionRunner.emit(extensionEvent);
		}
	}

	/**
	 * Subscribe to agent events.
	 * Session persistence is handled internally (saves messages on message_end).
	 * Multiple listeners can be added. Returns unsubscribe function for this listener.
	 */
	subscribe(listener: AgentSessionEventListener): () => void {
		this._eventListeners.push(listener);

		// Return unsubscribe function for this specific listener
		return () => {
			const index = this._eventListeners.indexOf(listener);
			if (index !== -1) {
				this._eventListeners.splice(index, 1);
			}
		};
	}

	subscribePromptProgress(listener: (progress: PromptProgress) => void): () => void {
		this._promptProgressListeners.push(listener);
		return () => {
			const index = this._promptProgressListeners.indexOf(listener);
			if (index !== -1) {
				this._promptProgressListeners.splice(index, 1);
			}
		};
	}

	notifyPromptProgress(progress: PromptProgress): void {
		if (this._disposed || !this.agent.state.isStreaming) return;
		for (const listener of [...this._promptProgressListeners]) {
			listener(progress);
		}
	}

	/** Disconnect from agent events during disposal. */
	private _disconnectFromAgent(): void {
		if (this._unsubscribeAgent) {
			this._unsubscribeAgent();
			this._unsubscribeAgent = undefined;
		}
	}

	/**
	 * Disconnect synchronously. Await the returned promise to finish cleanup of an owned model runtime.
	 */
	dispose(): void | Promise<void> {
		if (this._disposed) return this._modelRuntimeDisposal;
		this._disposed = true;
		this._compactionInputs = [];
		this._compactionFlushAbortController?.abort();
		this.workingSessionGate.invalidate("Native session disposed");
		// Dispose is synchronous, so abort as a backstop. Releasing the hold below lets the usage of a
		// run that already settled still be written; aborted runs skip their commit and message.
		this._abortBackgroundRuns("Native session disposed");
		void this.workingSessionGate.reservation?.release();
		this._flushBackgroundRuns();
		this._workingSessionRequest?.reject(new Error("Native session disposed"));
		this._workingSessionRequest = undefined;
		try {
			this.abortRetry();
			// abortCompaction() stops only a running block request and lets its compaction be stored.
			this._providerSummaryAbortController?.abort();
			this._manualCompaction?.controller.abort();
			this._autoCompactionAbortController?.abort();
			this.abortBranchSummary();
			this.abortBash();
			this.agent.abort();
		} catch {
			// Dispose must succeed even if an abort hook throws.
		}

		// Dispose ends the observed waits now; their async continuations run after listeners detach.
		const lifecycle = this._runLifecycle;
		if (this._retryAbortController) lifecycle?.emit({ kind: "resume", reason: "retry" });
		if (this._autoCompactionAbortController) lifecycle?.emit({ kind: "resume", reason: "compaction" });
		if (this._retryAttempt > 0) lifecycle?.emit({ kind: "recovery", reason: "retry", outcome: "cancelled" });
		this._observeRunSettled(true);
		this._extensionRunner.invalidate();
		this._loadedExtensions = [];
		this._disconnectFromAgent();
		this._eventListeners = [];
		this._promptProgressListeners = [];
		if (this._cacheWarmer) {
			this._cacheWarmer.onWarmed = undefined;
			this._cacheWarmer.cancel();
		}
		if (this.settingsManager.beforeMutation === this.workingSessionGate.beforeMutation) {
			this.settingsManager.beforeMutation = undefined;
		}
		if (this.settingsManager.runWorkingSessionActivity === this._settingsRunWorkingSessionActivity) {
			this.settingsManager.runWorkingSessionActivity = undefined;
		}
		cleanupSessionResources(this.sessionManager.getCacheSessionId());
		if (this._ownsModelRuntime) {
			this._modelRuntimeDisposal = this._modelRuntime.dispose();
			// Existing callers can still dispose synchronously; awaiters receive any cleanup error.
			void this._modelRuntimeDisposal.catch(() => {});
			return this._modelRuntimeDisposal;
		}
	}

	// =========================================================================
	// Read-only State Access
	// =========================================================================

	/** Refresh the public finalized transcript from the canonical session projection. */
	refreshContext(): void {
		this._refreshFinalizedContext();
	}

	/** Full agent state */
	get state(): AgentState {
		this._flushToolLoadoutIfDirty();
		return this.agent.state;
	}

	/** Current cache-warming state and the policy inputs that produced it. */
	get cacheWarmingStatus(): CacheWarmingStatus | undefined {
		return this._cacheWarmer?.status;
	}

	/** Persist the cache-warming mode and immediately reconcile active warming. */
	setCacheWarmingMode(mode: CacheWarmingMode): void {
		this.settingsManager.setCacheWarmingMode(mode);
		this._cacheWarmer?.onModeChanged();
	}

	/** Current model (may be undefined if not yet selected) */
	get model(): Model<any> | undefined {
		return this.agent.state.model;
	}

	get persistentRequested(): boolean {
		return this.agent.state.persistent;
	}

	get persistent(): boolean {
		return this.persistentRequested && this.model !== undefined && supportsPersistentMode(this.model);
	}

	get persistentProtocol(): "codex" | "responses" {
		return this.model ? this._persistentProtocol(this.model, this.messages) : "responses";
	}

	private _persistentProtocol(model: Model<Api>, messages: readonly { role: string }[]): "codex" | "responses" {
		const signIn =
			this._openAIRequest?.model === model
				? this._openAIRequest.signIn
				: this._modelRuntime.usesChatGPTSignIn(model);
		return model.api === "openai-codex-responses" ||
			model.provider === "chatgpt-rotate" ||
			signIn ||
			persistentHistory(model, messages) === "fixed"
			? "codex"
			: "responses";
	}

	private _requiresHostedMode(model: Model<Api>): boolean {
		return supportsPersistentMode(model) && persistentHistory(model, this.messages) === "hosted";
	}

	private _beforePersistentMutation(): void {
		// An in-memory fork reuses this manager for the replacement session.
		if (this._disposed) throw new Error("Cannot change persistent mode on a disposed session");
		this.workingSessionGate.beforeMutation();
	}

	private _assertNoPendingPersistentRequest(): void {
		if (this.agent.hasPendingPersistentRequest) {
			throw new Error("Wait for the active persistent turn to finish or abort it before /persistent off.");
		}
	}

	setPersistent(enabled: boolean): void {
		this._beforePersistentMutation();
		if (enabled && (!this.model || !supportsPersistentMode(this.model))) {
			throw new Error("The selected model does not support persistent mode");
		}
		if (!enabled && this.model && this._requiresHostedMode(this.model)) {
			throw new Error(
				"OpenAI requires persistent mode in this hosted context. Use /new or reset the entire context before /persistent off.",
			);
		}
		if (!enabled) this._assertNoPendingPersistentRequest();
		if (enabled === this.persistentRequested) return;
		this.sessionManager.appendPersistentChange(enabled);
		this.agent.setPersistent(enabled);
		if (enabled && this.persistentProtocol === "codex") renewPersistentBudget(this.sessionManager);
		this._syncPersistentClock();
		this._emit({ type: "persistent_changed", enabled });
	}

	queuePersistentDeadlineRenewal(): void {
		this._beforePersistentMutation();
		if (!this.model || !this.persistent) throw new Error("Persistent mode is off");
		if (this.persistentProtocol === "codex") renewPersistentBudget(this.sessionManager);
		else this.sessionManager.queuePersistentRenewal(this.model);
	}

	private _registerPersistentClock(): AgentTool | undefined {
		if (
			!this.model ||
			!supportsPersistentMode(this.model) ||
			this._toolRegistry.has("clock") ||
			!this._isAllowedTool("clock")
		)
			return undefined;
		return this._applyRegisteredTool({
			definition: this._persistentClock,
			sourceInfo: createSyntheticSourceInfo(`${BUILTIN_PATH_PREFIX}clock`, { source: "builtin" }),
		});
	}

	private _syncPersistentClock(): void {
		this._registerPersistentClock();
		if (this._toolDefinitions.get("clock")?.definition !== this._persistentClock) return;
		const names = this.getActiveToolNames();
		const active = this._isActivatedOnRegistration("clock");
		if (names.includes("clock") !== active) {
			this._setActiveTools(active ? [...names, "clock"] : names.filter((name) => name !== "clock"));
		}
	}

	private _allowsHostedClock(): boolean {
		return (
			this._isAllowedTool("clock") &&
			this._enabledByToolModifiers("clock") &&
			this.settingsManager.getToolExposure("clock") !== "hidden"
		);
	}

	/** Finalize against the actual dispatch model, after agent_start and context hooks have settled. */
	private _preparePersistentRequest(
		model: Model<Api>,
		context: AgentContext,
		transcript: TranscriptContext,
	): PersistentOptions {
		const selected = modelsAreEqual(model, this.model) && model.api === this.model?.api;
		const persistent =
			supportsPersistentMode(model) &&
			((selected && this.persistent) || persistentHistory(model, transcript.messages) === "hosted");
		const renewalEntryId = persistent ? this.sessionManager.pendingPersistentRenewalId(model) : undefined;
		let renew: boolean | undefined;
		const prepare = (dispatch: TranscriptContext) => {
			const client = persistent && this._persistentProtocol(model, dispatch.messages) === "codex";
			if (persistent && !client && !this._allowsHostedClock()) {
				throw new Error(
					"Hosted persistent mode requires the clock tool. Allow clock or start a new session without Persistent.",
				);
			}
			// Credential retries reuse this request's intent, never a renewal queued while it was pending.
			if (renewalEntryId !== undefined && renew === undefined) {
				this.sessionManager.consumePersistentRenewal(model, renewalEntryId);
				renew = true;
			}
			const refreshClient = client && renew;
			if (refreshClient) {
				renewPersistentBudget(this.sessionManager);
				renew = false;
			}
			const clockMode = client ? "client" : "none";
			const options = this._runSystemPromptOptions;
			if (
				options &&
				(refreshClient ||
					clockMode !== this._runPersistentClockMode ||
					(selected && (options.model?.id !== model.id || options.model.provider !== model.provider)))
			) {
				this._reconcilePersistentPrompt(model, context, dispatch, options, clockMode);
				// The runtime and direct pi-ai calls normalize their own transcript object.
				transcript.messages = dispatch.messages;
			}
			return renew ?? false;
		};
		if (persistent && model.provider === "openai") {
			return {
				persistent,
				renewPersistentDeadline: renewalEntryId !== undefined,
				preparePersistent: (signIn, dispatch) => {
					this._openAIRequest = { model, signIn };
					if (model === this.model) this._syncPersistentClock();
					return prepare(dispatch);
				},
			};
		}
		return { persistent, renewPersistentDeadline: prepare(transcript) };
	}

	private _reconcilePersistentPrompt(
		model: Model<Api>,
		context: AgentContext,
		transcript: TranscriptContext,
		options: NormalizedBuildSystemPromptOptions,
		clockMode: "client" | "none",
	): void {
		// Context hooks can change the next loadout. Only reconcile Pi's clock on this request's snapshot.
		let tools = context.tools ?? this.state.tools;
		if (this._toolDefinitions.get("clock")?.definition === this._persistentClock) {
			const clock = this._toolRegistry.get("clock");
			if (clockMode === "none") tools = tools.filter((tool) => tool.execute !== clock?.execute);
			else if (clock && !tools.some((tool) => tool.name === "clock") && this._isActivatedOnRegistration("clock")) {
				tools = [...tools, clock];
				// Codemode-only loadouts can first hide the clock when it becomes active.
				if (this._hiddenDeclarations.has("clock") && !options.hiddenTools.includes("clock"))
					options.hiddenTools.push("clock");
			}
		}
		context.tools = tools;
		this._runPersistentClockMode = clockMode;
		options.selectedTools = tools.map((tool) => tool.name);
		options.model = { provider: model.provider, id: model.id, name: model.name };
		if (!this._persistentPromptOverridden) {
			if (clockMode === "client") refreshPersistentPrompt(options, this);
			else delete options.sections.persistent_mode;
		}
		const current = getCurrentSystemMessage(transcript.messages);
		const desired = buildSystemPromptSections(options);
		const sections: Record<string, string | null> = {};
		if (options.forceSystemPrompt === undefined) {
			for (const key of ["persistent_mode", "model"]) {
				if (current?.sections?.[key] !== desired[key]) sections[key] = desired[key] ?? null;
			}
		}
		const clock = options.hiddenTools.includes("clock") ? undefined : tools.find((tool) => tool.name === "clock");
		const declared = current?.toolsAdded?.some((tool) => tool.name === "clock");
		if (!Object.keys(sections).length && !!clock === !!declared) return;
		// Persist the same correction we send so a reconnect replays the original signed prefix.
		const update: SystemMessage = {
			role: "system",
			content: "",
			timestamp: Date.now(),
			sections,
			...(clock && !declared ? { toolsAdded: [toToolDeclaration(clock)] } : {}),
			...(!clock && declared ? { toolsRemoved: [{ name: "clock" }] } : {}),
		};
		this._appendRequestSystemUpdate(update);
		transcript.messages = [...transcript.messages, update];
		context.messages.push(update);
	}

	private _appendRequestSystemUpdate(update: SystemMessage): void {
		const id = this.sessionManager.appendMessage(update);
		this._entryIdsByMessage.set(update, id);
		this.agent.state.messages.push(update);
	}

	/** Current thinking level */
	get thinkingLevel(): ThinkingLevel {
		return this.agent.state.thinkingLevel;
	}

	/** Under a virtual selection, the physical model and thinking level of the latest successful response. */
	get routedModel(): { model: Model<any>; thinkingLevel?: ThinkingLevel } | undefined {
		if (!this.model || !isVirtualModel(this.model)) return undefined;
		const latest = findLatestResponse(this.agent.state.messages);
		const model = latest && this._modelRuntime.getPhysicalModel(latest.provider, latest.model);
		return model && { model, thinkingLevel: latest?.thinkingLevel };
	}

	/** Whether the session is currently processing an agent run or post-run continuation. */
	get isStreaming(): boolean {
		return this._isAgentRunActive;
	}

	get isIdle(): boolean {
		return (
			!this._isAgentRunActive &&
			!this.agent.state.isStreaming &&
			!this.isRetrying &&
			!this.isCompacting &&
			(this._compactionFlushAbortController === undefined || this._settledEmission !== undefined)
		);
	}

	/** Settled handlers and the turns they deferred can still be pending when the foreground is idle. */
	get isSettling(): boolean {
		return (
			this._settledEmission !== undefined || this._deferredSettledActions.length > 0 || this._settledBatches.size > 0
		);
	}

	/** Base prompt options paired with the session's active model identity. */
	private _currentBaseSystemPromptOptions(): NormalizedBuildSystemPromptOptions {
		this._flushToolLoadoutIfDirty();
		this._baseSystemPromptOptions.model = this._promptModel();
		return this._baseSystemPromptOptions;
	}

	/** Current effective system prompt, including changes not yet sent to the model. */
	get systemPrompt(): string {
		this._flushToolLoadoutIfDirty();
		return buildSystemPrompt({
			...(this._runSystemPromptOptions ?? this._currentBaseSystemPromptOptions()),
			model: this._promptModel(),
		});
	}

	/** Snapshot of the current run's prompt inputs, or the base inputs between runs. */
	getEffectiveSystemPromptOptions(): BuildSystemPromptOptions {
		this._flushToolLoadoutIfDirty();
		return normalizeBuildSystemPromptOptions(this._runSystemPromptOptions ?? this._currentBaseSystemPromptOptions());
	}

	/** The model section's identity: always the model the next request goes to. */
	private _promptModel(): SystemPromptModel | undefined {
		const model = this.agent.state.model;
		if (!model) return undefined;
		return { id: model.id, name: model.name, provider: model.provider };
	}

	/** Current retry attempt (0 if not retrying) */
	get retryAttempt(): number {
		return this._retryAttempt;
	}

	/**
	 * Get the names of currently active tools, which are the tools declared to the model.
	 * Tools with `codemode` or `deferred` exposure or an explicit `"tools"` caller can be callable
	 * without being active.
	 */
	getActiveToolNames(): string[] {
		this._flushToolLoadoutIfDirty();
		return this.agent.state.tools.map((t) => t.name);
	}

	/** Get the names of the tools that tools can call through `ctx.executeTool()`. */
	getCallableToolNames(): string[] {
		return this._getCallableTools().map((t) => t.name);
	}

	/**
	 * Get all configured tools with name, description, parameter and output schemas, prompt guidelines, and source metadata.
	 */
	getAllTools(): ToolInfo[] {
		// A -name modifier opts out of automatic activation, not a later explicit selection.
		const modifiers = this._toolModifiers();
		const enabled = modifiers.length
			? new Set([...applyToolModifiers([...this._toolDefinitions.keys()], modifiers), ...this.getActiveToolNames()])
			: undefined;
		return Array.from(this._toolDefinitions.values()).map(({ definition, sourceInfo }) => ({
			name: definition.name,
			description: definition.description,
			parameters: definition.parameters,
			outputSchema: definition.outputSchema,
			promptGuidelines: definition.promptGuidelines,
			exposure: this._getToolExposure(definition.name),
			...(this._restoredDeactivatedToolNames.has(definition.name) || (enabled && !enabled.has(definition.name))
				? { deactivated: true as const }
				: {}),
			...(definition.callers ? { callers: [...definition.callers] } : {}),
			...(definition.namespace ? { namespace: definition.namespace } : {}),
			...(definition.annotations ? { annotations: { ...definition.annotations } } : {}),
			...(definition.reachesTools ? { reachesTools: definition.reachesTools } : {}),
			sourceInfo,
		}));
	}

	getToolDefinition(name: string): ToolDefinition | undefined {
		return this._toolDefinitions.get(name)?.definition;
	}

	/**
	 * Set active tools by name.
	 * Only registered tools that allow the model to call them can be enabled.
	 * Pending tools omitted from this explicit selection are deselected.
	 * Also rebuilds the system prompt to reflect the new tool set.
	 * Changes take effect on the next agent turn.
	 */
	setActiveToolsByName(toolNames: string[]): void {
		this.workingSessionGate.beforeMutation();
		for (const name of this._pendingToolNames) {
			if (!toolNames.includes(name)) {
				this._pendingToolNames.delete(name);
				this._restoredDeactivatedToolNames.add(name);
			}
		}
		this._recordToolDeselections(toolNames);
		this._setActiveTools(toolNames);
	}

	private _setActiveToolsFromExtension(toolNames: string[]): void {
		// Extensions often derive this list from pi.getActiveTools(), which omits pending names.
		// Including a pending name explicitly means the caller chose which pending tools to keep.
		if (
			toolNames.length === 0 ||
			toolNames.some((name) => this._pendingToolNames.has(name)) ||
			this.getActiveToolNames().some((name) => this._restoredToolNames.has(name) && !toolNames.includes(name))
		) {
			this.setActiveToolsByName(toolNames);
			return;
		}
		this.workingSessionGate.beforeMutation();
		this._recordToolDeselections(toolNames);
		this._setActiveTools(toolNames);
	}

	private _recordToolDeselections(toolNames: string[]): void {
		const selected = new Set(toolNames);
		for (const name of this.getActiveToolNames()) {
			if (selected.has(name)) continue;
			// MCP withdraws declarations after demoting tools to indirect exposure. That cleanup
			// isn't a request to keep them off if the server later offers them directly again.
			if (isMcpToolName(name) && !this._isDeclarable(name)) continue;
			this._restoredDeactivatedToolNames.add(name);
		}
	}

	private _setActiveTools(toolNames: string[]): void {
		this._toolLoadoutDirty = false;
		const previous = this.agent.state.tools;
		const selectedTools = this._applyToolLoadout(toolNames, this._runSystemPromptOptions);
		if (
			previous.length !== selectedTools.length ||
			previous.some((tool, index) => tool.name !== selectedTools[index])
		) {
			this.toolRegistryVersion++;
		}
		for (const name of this._pendingToolNames) {
			if (!this._isToolUnavailable(name)) this._pendingToolNames.delete(name);
		}
		this._rebuildSystemPrompt(selectedTools);
	}

	private _scheduleDirtyToolLoadoutFlush(): void {
		this._toolLoadoutDirty = true;
		if (this._toolLoadoutFlushScheduled) return;
		this._toolLoadoutFlushScheduled = true;
		queueMicrotask(() => {
			this._toolLoadoutFlushScheduled = false;
			if (this._disposed) {
				this._toolLoadoutDirty = false;
				return;
			}
			this._flushToolLoadoutIfDirty();
		});
	}

	/** Declarations hidden from requests, always flushed past any pending batch tool registration. */
	private get _hiddenDeclarations(): ReadonlySet<string> {
		this._flushToolLoadoutIfDirty();
		return this._hiddenDeclarationsRaw;
	}

	private _flushToolLoadoutIfDirty(): void {
		if (!this._toolLoadoutDirty) return;
		this._toolLoadoutDirty = false;
		this._setActiveTools(this.getActiveToolNames());
	}

	/** A hidden registration withdraws the tool; exposure settings do not undo registration. */
	private _isToolUnavailable(name: string): boolean {
		return !this._toolRegistry.has(name) || this._toolDefinitions.get(name)?.definition.exposure === "hidden";
	}

	private _setToolFilters(allowed?: string[], excluded?: string[]): void {
		this._allowedToolNames = allowed?.slice();
		this._excludedToolNames = excluded?.slice();
		this._allowedTools = allowed ? createToolNameMatcher(allowed) : undefined;
		this._excludedTools = excluded ? createToolNameMatcher(excluded) : undefined;
		this._allowlistFiltersMcp =
			allowed !== undefined && (allowed.length === 0 || allowed.some((entry) => entry.startsWith("mcp__")));
	}

	/**
	 * Whether `--tools` and `--exclude-tools` keep the tool registered. MCP tools stay registered
	 * unless the allowlist filters them (see `_allowlistFiltersMcp`).
	 */
	private _isAllowedTool(name: string): boolean {
		if (this._excludedTools?.(name)) return false;
		if (!this._allowedTools || this._allowedTools(name)) return true;
		return !this._allowlistFiltersMcp && isMcpToolName(name);
	}

	/**
	 * Whether the tool may be active, which declares it to the model. MCP tools the allowlist keeps
	 * without matching them are only for codemode and tool_search: they may be declared only when
	 * tool_search can load them (`codemode` or `deferred` exposure and tool_search registered). This
	 * also applies to tools restored from the transcript, activated by a reload or set by extensions.
	 */
	private _isActivatable(name: string): boolean {
		if (!this._supportsModelCaller(name)) return false;
		if (!this._allowedTools || this._allowedTools(name) || !isMcpToolName(name)) return true;
		const exposure = this._getToolExposure(name);
		return (exposure === "codemode" || exposure === "deferred") && this._toolRegistry.has("tool_search");
	}

	/**
	 * The exposure in effect: the `toolExposure` setting's, else the one the tool registered with.
	 * A tool registered `hidden` stays hidden. Settings cannot move a non-declarable MCP schema
	 * into a model exposure; scripts must still be able to call it.
	 */
	private _getToolExposure(name: string): ToolExposure {
		const registered = this._toolDefinitions.get(name)?.definition.exposure ?? "direct";
		if (registered === "hidden") return registered;
		const exposure = this.settingsManager.getToolExposure(name) ?? registered;
		return this._nonDeclarableMcpTools.has(name) && exposure === "direct" ? "codemode" : exposure;
	}

	private _supportsModelCaller(name: string): boolean {
		return (
			!this._nonDeclarableMcpTools.has(name) &&
			allowsModelCaller(this._toolDefinitions.get(name)?.definition.callers)
		);
	}

	/** Tools callable through `ctx.executeTool()`, subject to caller and exposure policy. */
	private _getCallableTools(active: ReadonlySet<string> = new Set(this.getActiveToolNames())): AgentTool[] {
		return [...this._toolRegistry.values()].filter((tool) =>
			allowsToolCaller(
				this._toolDefinitions.get(tool.name)?.definition.callers,
				this._getToolExposure(tool.name),
				active.has(tool.name),
			),
		);
	}

	/** The session's tools as `prepareLoadout` and `directCallError` see them, with `declared` the active tools. */
	private _toolLoadout(declared: AgentTool[]): ToolLoadout {
		return {
			declared,
			callable: this._getCallableTools(new Set(declared.map((tool) => tool.name))),
			registered: [...this._toolRegistry.values()],
			getExposure: (name) => this._getToolExposure(name),
			getNamespace: (name) => this._toolDefinitions.get(name)?.definition.namespace,
			getPromptGuidelines: (name) => this._toolPromptGuidelines.get(name) ?? [],
		};
	}

	/**
	 * Apply the active selection to the agent and its prompt, returning the selected names. The active tools are
	 * the registered, non-hidden ones the model may call. Active tools with a
	 * `prepareLoadout` hook can change the declared descriptions and hide declarations from
	 * requests (see {@link _installHiddenDeclarationsProjection}).
	 *
	 * The active tools are a set: tools that stay active keep their current order and newly active
	 * ones are appended, so reordering the same names does not change the prompt (#11495).
	 */
	private _applyToolLoadout(toolNames: string[], prompt: NormalizedBuildSystemPromptOptions | undefined): string[] {
		this._toolLoadoutDirty = false;
		const requested = new Set(toolNames);
		const kept = this.getActiveToolNames().filter((name) => requested.has(name));
		const tools = [...new Set([...kept, ...requested])].flatMap((name) => {
			const tool = this._toolRegistry.get(name);
			return tool && this._getToolExposure(name) !== "hidden" && this._isActivatable(name) ? [tool] : [];
		});
		const hooks = tools.flatMap((tool) => {
			const entry = this._toolDefinitions.get(tool.name);
			return entry?.definition.prepareLoadout ? [entry] : [];
		});
		const loadoutHidden = new Set<string>();
		let declared = tools;
		if (hooks.length > 0) {
			const loadout = this._toolLoadout(tools);
			const descriptions = new Map<string, string>();
			for (const { definition, sourceInfo } of hooks) {
				try {
					const changes = definition.prepareLoadout?.(loadout);
					for (const [name, description] of Object.entries(changes?.descriptions ?? {})) {
						descriptions.set(name, description);
					}
					for (const name of changes?.hiddenDeclarations ?? []) loadoutHidden.add(name);
				} catch (error) {
					this._extensionRunner.emitError({
						extensionPath: sourceInfo.path,
						event: "prepare_loadout",
						error: error instanceof Error ? error.message : String(error),
						stack: error instanceof Error ? error.stack : undefined,
					});
				}
			}
			declared = tools.map((tool) => {
				const description = descriptions.get(tool.name);
				return description === undefined ? tool : { ...tool, description };
			});
		}
		const hidden = new Set(this._modelExcludedDeclarations);
		for (const name of loadoutHidden) hidden.add(name);
		this._loadoutHiddenDeclarations = loadoutHidden;
		this._hiddenDeclarationsRaw = hidden;
		this._contextUsageCache = undefined;
		this.agent.state.tools = declared;
		for (const { name } of declared) this._restoredDeactivatedToolNames.delete(name);
		// A later tool in this batch can inspect the loadout before the next turn refresh.
		// Publish selection and visibility together, retaining the run's other prompt overrides.
		const selectedTools = declared.map((tool) => tool.name);
		if (prompt) {
			prompt.selectedTools = selectedTools;
			prompt.hiddenTools = [...hidden];
		}
		return selectedTools;
	}

	/** Whether compaction or branch summarization is currently running */
	get isCompacting(): boolean {
		return (
			this._autoCompactionAbortController !== undefined ||
			this.isManuallyCompacting ||
			this._branchSummaryAbortController !== undefined
		);
	}

	/** @internal Editor prompts can join the native queue during manual compaction. */
	get isManuallyCompacting(): boolean {
		return this._manualCompaction?.active === true;
	}

	/** All messages including custom types like BashExecutionMessage */
	get messages(): AgentMessage[] {
		return this.agent.state.messages;
	}

	/** Known entry ID for this exact message object, not a copy. Live messages are indexed when saved. */
	getMessageEntryId(message: AgentMessage): string | undefined {
		return this._entryIdsByMessage.get(message);
	}

	/** Current steering mode */
	get steeringMode(): "all" | "one-at-a-time" {
		return this.agent.steeringMode;
	}

	/** Current follow-up mode */
	get followUpMode(): "all" | "one-at-a-time" {
		return this.agent.followUpMode;
	}

	/** Current session file path, or undefined if sessions are disabled */
	get sessionFile(): string | undefined {
		return this.sessionManager.getSessionFile();
	}

	/** Current session ID */
	get sessionId(): string {
		return this.sessionManager.getSessionId();
	}

	/** Current session display name, if set */
	get sessionName(): string | undefined {
		return this.sessionManager.getSessionName();
	}

	/** Scoped models for cycling (from --models flag) */
	get scopedModels(): ReadonlyArray<{ model: Model<any>; thinkingLevel?: ThinkingLevel }> {
		return this._scopedModels;
	}

	/** Update scoped models for cycling */
	setScopedModels(scopedModels: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>): void {
		this.workingSessionGate.beforeMutation();
		this._scopedModels = scopedModels;
	}

	/** File-based prompt templates */
	get promptTemplates(): ReadonlyArray<PromptTemplate> {
		return this._resourceLoader.getPrompts().prompts;
	}

	private _normalizePromptSnippet(text: string | undefined): string | undefined {
		if (!text) return undefined;
		const oneLine = text
			.replace(/[\r\n]+/g, " ")
			.replace(/\s+/g, " ")
			.trim();
		return oneLine.length > 0 ? oneLine : undefined;
	}

	private _normalizePromptGuidelines(guidelines: string[] | undefined): string[] {
		if (!guidelines || guidelines.length === 0) {
			return [];
		}

		const unique = new Set<string>();
		for (const guideline of guidelines) {
			const normalized = guideline.trim();
			if (normalized.length > 0) {
				unique.add(normalized);
			}
		}
		return Array.from(unique);
	}

	private _rebuildSystemPrompt(toolNames: string[]): void {
		const validToolNames = toolNames.filter((name) => this._toolRegistry.has(name));
		const toolSnippets: Record<string, string> = {};
		for (const name of this._toolRegistry.keys()) {
			const snippet = this._toolPromptSnippets.get(name);
			// Tools without a snippet are not listed.
			if (snippet) toolSnippets[name] = snippet;
		}

		const loaderSystemPrompt = this._resourceLoader.getSystemPrompt();
		const loaderAppendSystemPrompt = this._resourceLoader.getAppendSystemPrompt();
		const appendSystemPrompt = loaderAppendSystemPrompt.length > 0 ? loaderAppendSystemPrompt.join("\n\n") : "";
		const loadedSkills = this._resourceLoader.getSkills().skills.map((skill) => {
			const exposure = this.settingsManager.getSkillExposure(skill.name, skill.sourceInfo.source);
			if (exposure === undefined) return skill;
			return { ...skill, disableModelInvocation: exposure === "manual" };
		});
		const loadedContextFiles = this._resourceLoader.getAgentsFiles().agentsFiles;

		this._baseSystemPromptOptions = normalizeBuildSystemPromptOptions({
			cwd: this._cwd,
			host: resolveHostEnvironmentInfo({ shellPath: this.settingsManager.getShellPath() }),
			skills: loadedSkills,
			contextFiles: loadedContextFiles,
			customPrompt: loaderSystemPrompt,
			appendSystemPrompt,
			selectedTools: validToolNames,
			hiddenTools: [...this._hiddenDeclarations],
			model: this._promptModel(),
			toolSnippets,
			toolGuidelines: Object.fromEntries(this._toolPromptGuidelines),
		});
	}

	/**
	 * Apply a prompt and tool loadout for the next request. Sets the executable tools and
	 * returns a system message patching the prompt sections the model currently has (replayed
	 * from `messages`), or undefined when the prompt is unchanged. Tool changes are declared by
	 * the agent loop before the request.
	 *
	 * A forced prompt does not affect the transcript: the structured sections are still diffed
	 * and persisted, and the forced text is projected onto the request by
	 * {@link _installAgentForcedPromptProjection}.
	 */
	private _preparePromptAndToolLoadout(
		options: NormalizedBuildSystemPromptOptions,
		messages: AgentMessage[] = this.agent.state.messages,
	): SystemMessage | undefined {
		this._applyToolLoadout(options.selectedTools, options);
		this._baseSystemPromptOptions.hiddenTools = [...this._hiddenDeclarations];
		const clockMode = this.persistent && this.persistentProtocol === "codex" ? "client" : "none";
		if (
			!this._persistentPromptOverridden &&
			(options.forceSystemPrompt === undefined || clockMode !== this._runPersistentClockMode)
		)
			refreshPersistentPrompt(options, this);
		this._runPersistentClockMode = clockMode;
		// The model may have changed since the options were built (setModel, cycleModel, extensions).
		options.model = this._promptModel();
		return buildSystemPromptUpdate(getCurrentSystemMessage(messages)?.sections ?? {}, options);
	}

	/**
	 * Send a forced prompt as the provider's leading system prompt without recording it.
	 *
	 * A `before_agent_start` handler that returns `systemPrompt` needs that exact text at the
	 * head of the request; a mid-conversation system message would leave the original prompt
	 * in place. The forced text is a rendering of the current prompt, so the transcript keeps
	 * its structured sections and the request is projected instead: the system messages
	 * collapse into one head holding the forced text and the current tools. Runs after the
	 * `context` extension handlers.
	 */
	/**
	 * Remove declarations hidden by caller policy or `prepareLoadout` from every request,
	 * including declarations recorded before the tool was hidden. The transcript stays intact.
	 */
	private _installHiddenDeclarationsProjection(): void {
		const previousTransformContext = this.agent.transformContext;
		this.agent.transformContext = async (messages, signal, receiptCopies) => {
			const transformed = previousTransformContext
				? await previousTransformContext(messages, signal, receiptCopies)
				: messages;
			const hidden = this._hiddenDeclarations;
			this._requestHiddenDeclarations = hidden;
			const projected = projectToolVisibilityUsage(transformed, hidden);
			if (hidden.size === 0) return projected;
			return projected.map((message) => {
				if (message.role !== "system" || (!message.toolsAdded && !message.toolsRemoved)) return message;
				const { toolsAdded, toolsRemoved, ...rest } = message;
				const added = toolsAdded?.filter((tool) => !hidden.has(tool.name)) ?? [];
				const removed = toolsRemoved?.filter((tool) => !hidden.has(tool.name)) ?? [];
				return {
					...rest,
					...(added.length > 0 ? { toolsAdded: added } : {}),
					...(removed.length > 0 ? { toolsRemoved: removed } : {}),
				};
			});
		};
	}

	private _installAgentForcedPromptProjection(): void {
		const previousTransformContext = this.agent.transformContext;
		this.agent.transformContext = async (messages, signal, receiptCopies) => {
			const transformed = previousTransformContext
				? await previousTransformContext(messages, signal, receiptCopies)
				: messages;
			const forced = this._runSystemPromptOptions?.forceSystemPrompt;
			if (forced === undefined) return transformed;
			const current = getCurrentSystemMessage(transformed);
			const head: SystemMessage = {
				role: "system",
				content: forced,
				...(current?.hostedPersistentModels ? { hostedPersistentModels: current.hostedPersistentModels } : {}),
				...(current?.toolsAdded ? { toolsAdded: current.toolsAdded } : {}),
				timestamp: current?.timestamp ?? Date.now(),
			};
			// The forced head is not the one a summary block was written under: its text stands in.
			const standIn = getProviderSummaryStandIn(transformed);
			return [head, ...(standIn ? [standIn] : []), ...transformed.filter((message) => message.role !== "system")];
		};
	}

	/**
	 * Identify `tool_search`-loaded (`deferred`/`codemode`) tools that are neither in the leading
	 * system message's initial tool list nor used in the current window or retained tail.
	 * Retain-none compactions (`firstKeptEntryId === null`, such as `new_context`) start a clean
	 * window and drop all search-loaded tools.
	 * Returns an empty set when `tool_search` is inactive so pruned tools remain reloadable on demand.
	 */
	private _findIdleSearchLoadedTools(
		firstKeptEntryId: string | null,
		manager: SessionManager = this.sessionManager,
	): Set<string> {
		const activeNames = this.getActiveToolNames();
		if (!activeNames.includes("tool_search")) return new Set();
		const projection = manager.buildSessionProjection();
		const leading = projection.messages.find((message): message is SystemMessage => message.role === "system");
		if (!leading) return new Set();
		const initialToolNames = new Set((leading.toolsAdded ?? []).map((tool) => tool.name));
		const candidates = activeNames.filter((name) => {
			if (initialToolNames.has(name)) return false;
			const exposure = this._getToolExposure(name);
			return exposure === "deferred" || exposure === "codemode";
		});
		if (candidates.length === 0) return new Set();
		if (firstKeptEntryId === null) return new Set(candidates);

		const kept = new Set<string>();
		const branch = activeSessionBranch(manager).path;
		const lastCompactionIndex = branch.findLastIndex((entry) => entry.type === "compaction");
		const windowEntryIds =
			lastCompactionIndex >= 0 ? new Set(branch.slice(lastCompactionIndex + 1).map((entry) => entry.id)) : undefined;
		const firstKeptIndex = projection.entries.findLastIndex((entry) => entry.sourceEntry.id === firstKeptEntryId);

		for (let i = 0; i < projection.entries.length; i++) {
			const entry = projection.entries[i];
			const inWindow = windowEntryIds === undefined || windowEntryIds.has(entry.sourceEntry.id);
			const inRetainedTail = firstKeptIndex >= 0 && i >= firstKeptIndex;
			if (!inWindow && !inRetainedTail) continue;
			for (const message of entry.messages) {
				if (message.role === "assistant") {
					for (const block of message.content) {
						if (block.type === "toolCall") kept.add(block.name);
					}
				} else if (message.role === "toolResult") {
					kept.add(message.toolName);
					if (
						inRetainedTail &&
						message.toolName === "tool_search" &&
						message.details &&
						typeof message.details === "object"
					) {
						const { loaded } = message.details as Partial<ToolSearchToolDetails>;
						if (Array.isArray(loaded)) {
							for (const name of loaded) {
								if (typeof name === "string") kept.add(name);
							}
						}
					}
				} else if (inRetainedTail && message.role === "system" && entry.sourceEntry.type !== "compaction") {
					for (const tool of message.toolsAdded ?? []) kept.add(tool.name);
				}
			}
		}
		return new Set(candidates.filter((name) => !kept.has(name)));
	}

	private _deactivatePrunedTools(pruned: ReadonlySet<string>): void {
		if (pruned.size === 0) return;
		for (const name of pruned) {
			this._pendingToolNames.delete(name);
			this._restoredToolNames.delete(name);
		}
		this._setActiveTools(this.getActiveToolNames().filter((name) => !pruned.has(name)));
	}

	/** Active branch system messages and every tool name ever added or removed on the branch. */
	private _getBranchToolTranscript(): {
		currentSystemMessages: SystemMessage[];
		mentioned: Set<string>;
	} {
		const branch = activeSessionBranch(this.sessionManager).path;
		const branchSystemMessages = branch.flatMap((entry) =>
			entry.type === "message" && entry.message.role === "system" ? [entry.message] : [],
		);
		const latestCompaction = branch.findLast((entry) => entry.type === "compaction");
		// Compaction snapshots may prune idle search-loaded tools, so replay the projected system
		// messages when the latest compaction recorded a system snapshot; fall back to raw branch
		// system messages for uncompacted branches or legacy pre-snapshot compactions.
		const projectedSystemMessages =
			latestCompaction?.type === "compaction" && latestCompaction.systemMessage !== undefined
				? projectionForAccounting(this.sessionManager).messages.filter(
						(message): message is SystemMessage => message.role === "system",
					)
				: [];
		const currentSystemMessages = projectedSystemMessages.length > 0 ? projectedSystemMessages : branchSystemMessages;
		// Tools the branch ever added or removed. Removed tools stay inactive.
		const mentioned = new Set(
			[...branchSystemMessages, ...projectedSystemMessages]
				.flatMap((message) => [...(message.toolsAdded ?? []), ...(message.toolsRemoved ?? [])])
				.map((tool) => tool.name),
		);
		return { currentSystemMessages, mentioned };
	}

	/**
	 * Restore the active tool loadout declared by the session transcript, if it declares one.
	 * Tools reachable only from other tools are never declared, but they do not depend on the active
	 * set, so the transcript's declarations are the whole loadout.
	 * @param modifiers `+name`/`-name` entries applied to the restored loadout.
	 */
	private _restoreToolsFromTranscript(modifiers: readonly string[]): void {
		this._pendingToolNames.clear();
		this._restoredToolNames.clear();
		this._restoredDeactivatedToolNames.clear();
		const { currentSystemMessages, mentioned } = this._getBranchToolTranscript();
		// No recorded loadout: keep the current tools.
		if (currentSystemMessages.length === 0) return;
		// Extension tools the branch never mentioned were registered after it recorded its loadout, so
		// they are activated like newly registered tools. Built-in tools follow `defaultTools` instead.
		const newTools = [...this._toolRegistry.keys()].filter(
			(name) =>
				!mentioned.has(name) && !this._baseToolDefinitions.has(name) && this._isActivatedOnRegistration(name),
		);
		// The recorded loadout plus the new tools, with `--tools +name`/`-name` applied.
		const names = applyToolModifiers(
			[...getCurrentTools(currentSystemMessages).map((tool) => tool.name), ...newTools],
			modifiers,
		);
		// Recorded tools that are unregistered or hidden can activate once available.
		// Excluded tools never register, so they are not kept pending.
		this._pendingToolNames = new Set(names.filter((name) => this._isAllowedTool(name)));
		for (const name of mentioned) {
			// Unlike discovery tools, an MCP server's tools can disappear from the journal
			// simply because the server was disabled or changed exposure.
			if (isMcpToolName(name) || this._pendingToolNames.has(name) || !this._isAllowedTool(name)) continue;
			this._restoredDeactivatedToolNames.add(name);
		}
		this._restoredToolNames = new Set(
			applyToolModifiers(
				getCurrentTools(currentSystemMessages).map((tool) => tool.name),
				modifiers,
			),
		);
		this._setActiveTools(names);
	}

	private _pendingTools(): string[] {
		return [...this._pendingToolNames];
	}

	// =========================================================================
	// Prompting
	// =========================================================================

	private _pendingSavedMcpTools(): string[] {
		return this._restoredWorkingSession ? [...this._pendingToolNames].filter((name) => isMcpToolName(name)) : [];
	}

	/**
	 * Start a run from a user or custom message. The session counts as busy from here on, so
	 * messages sent while before_agent_start handlers run are queued into this run instead of
	 * starting another, and an abort requested meanwhile aborts the run as soon as it exists.
	 * `onStarted` reports when the run's messages are prepared, before the first request.
	 */
	private async _startRun(
		runner: ExtensionRunner,
		trigger: BeforeAgentStartTrigger,
		options?: { onStarted?: () => void; recoverCompactionInput?: boolean; customDelivery?: "steer" | "followUp" },
	): Promise<void> {
		this.workingSessionGate.admitTurn(runner);
		const delivery = options?.customDelivery;
		const queuedTrigger =
			delivery &&
			trigger.messageType === "custom" &&
			!isHumanInput(trigger.message) &&
			(delivery === "followUp" ? this.agent.hasQueuedMessages() : this.agent.getQueuedMessages().steering.length > 0)
				? trigger.message
				: undefined;
		// A fresh custom wake cannot jump ahead of older input in its lane or the steering lane.
		if (queuedTrigger) {
			if (delivery === "followUp") this.agent.followUp(queuedTrigger);
			else this.agent.steer(queuedTrigger);
		}
		// The controller covers preparation too, so an abort requested meanwhile stops the run once it exists.
		this._agentRunAbortController = new AbortController();
		let lifecycle: RunLifecycle | undefined;
		try {
			const bus = this._resourceLoader.getEventBus?.();
			if (bus) lifecycle = new RunLifecycle(bus, this.sessionId, this.model);
		} catch {
			// Observations are optional, including for SDK hosts with their own resource loader.
		}
		this._runLifecycle = lifecycle;
		lifecycle?.emit({ kind: "start" });

		let preparing = true;
		try {
			let messages: AgentMessage[];
			try {
				messages = await this._prepareRun(trigger, queuedTrigger !== undefined);
			} catch (error) {
				// The caller sees a rejected wake. Retain earlier messages, never the rejected one.
				if (queuedTrigger) {
					if (delivery === "followUp") this.agent.removeFollowUp(queuedTrigger);
					else this.agent.removeSteering(queuedTrigger);
				}
				if (this._beforeCompactedRequest !== undefined) {
					lifecycle?.recordError(error, true);
					this._failedResponse = undefined;
					try {
						await this._emitAgentSettled();
					} catch {
						// A notification failure must not replace the original prompt error.
						this._resolveIdleWaitIfIdle();
					}
				} else {
					this._agentRunAbortController = undefined;
					this._flushPendingBashMessages();
					this._flushPendingCustomMessages();
					this._resolveIdleWaitIfIdle();
				}
				throw error;
			}
			// Messages held while the run was starting go before its starting messages, as they would
			// have while idle. No run exists yet, so they cannot split a tool call from its result.
			this._flushPendingBashMessages();
			this._flushPendingCustomMessages();
			options?.onStarted?.();
			if (
				options?.recoverCompactionInput &&
				!this.isManuallyCompacting &&
				this._branchSummaryAbortController === undefined &&
				!this._agentRunAbortRequested
			) {
				// Stop leaves held input pending. An explicit user run may recover it, but
				// recovery only queues input into this run; it never starts a new one.
				const flushController = this._reserveCompactionPromptFlush();
				if (flushController) await this._flushCompactionPrompts(flushController);
			}
			// Preparation stays a busy activity; only the run itself may be captured at turn boundaries.
			const restoreForeground = this.workingSessionGate.foreground();
			// Compaction before the prompt may have scheduled a retry; the new prompt replaces it.
			this._failedResponse = undefined;
			this._recordSelection();
			// The run records the loadout in the transcript; restored tools that did not register by now
			// are dropped, so a tool that never registers does not stay pending. A restored working session
			// keeps its saved tools pending instead, so one an extension registers after this run returns.
			if (!this._restoredWorkingSession) this._pendingToolNames.clear();
			preparing = false;
			try {
				if (queuedTrigger) await this.agent.continue("queued", messages);
				else await this.agent.prompt(messages);
				while (!this._agentRunAbortRequested) {
					const expired =
						this._lastAssistantResponse && isPersistentDeadlineExceeded(this._lastAssistantResponse.message);
					if (expired) this._lastAssistantResponse = undefined;
					else if (await this._handlePostAgentRun()) {
						if (this._agentRunAbortRequested) break;
						// Only a scheduled retry repeats the request. Cancellation also omits the failed assistant.
						await this.agent.continue(this._failedResponse ? "auto" : "queued");
						continue;
					}
					if (this._agentRunAbortRequested) break;
					const decision = await this._runBeforeSettleBoundary(expired ? "expired" : "active");
					// Input admitted while the boundary promise resolved still belongs to this run.
					// There is no await between this final queue check and entering settlement.
					const mode =
						decision ??
						(!expired &&
						this.agent.hasQueuedMessages() &&
						this._buildBoundaryContext([], "agent_before_settle").canContinue
							? "queued"
							: undefined);
					if (!mode || this._agentRunAbortRequested) break;
					await this.agent.continue(mode);
				}
			} catch (error) {
				if (this._retryAttempt > 0 && !this._agentRunAbortRequested) {
					// A thrown retry phase bypasses auto_retry_end. Clear the attempt here so
					// the next foreground run cannot claim a recovery from this one.
					this._retryAttempt = 0;
					lifecycle?.emit({ kind: "recovery", reason: "retry", outcome: "failed" });
				}
				lifecycle?.recordError(error, false);
				throw error;
			} finally {
				if (this._agentRunAbortRequested) this._finishCancelledRetry();
				this._failedResponse = undefined;
				this._requestModel = undefined;
				this._lastAssistantResponse = undefined;
				this._runSystemPromptOptions = undefined;
				this._runContextFilesReplaced = false;
				this._runPersistentClockMode = "none";
				this._persistentPromptOverridden = false;
				restoreForeground();
				await this._emitAgentSettled();
			}
		} catch (error) {
			// Preparation and notification failures may bypass native settlement. A deferred run
			// can also fail after this run settled, so only close the lifecycle we still own.
			if (lifecycle && this._runLifecycle === lifecycle) {
				lifecycle.recordError(error, preparing);
				this._observeRunSettled(this._agentRunAbortRequested);
			}
			throw error;
		}
	}

	/**
	 * Prepare a run and return its starting messages: compact first when needed, emit
	 * before_agent_start, apply the run's prompt options and tool loadout, and build the starting
	 * message followed by pending nextTurn messages (consumed here) and handler messages, with a
	 * system patch first when the prompt changed.
	 */
	private async _prepareRun(trigger: BeforeAgentStartTrigger, queuedTrigger: boolean): Promise<AgentMessage[]> {
		const target = this.routedModel?.model ?? this.model;
		if (target && usesGoogleApiSelection(target))
			await this._refreshGoogleApi(target, this._agentRunAbortController?.signal);
		// Check if we need to compact before sending (catches aborted responses).
		// The starting message is sent below, so do not call agent.continue() here.
		const lastAssistant = this._findLastAssistantMessage();
		if (lastAssistant) {
			await this._checkCompaction(lastAssistant, false);
		}

		if (
			this.model?.provider === "openai" &&
			(this.persistent || this._requiresHostedMode(this.model)) &&
			runtimeStreamFunctions.get(this.agent.streamFunction)?.modelRuntime !== this._modelRuntime
		) {
			await this._modelRuntime.refreshChatGPTSignIn(this.model);
		}
		this._syncPersistentClock();
		const baseOptions = this._currentBaseSystemPromptOptions();
		DefaultResourceLoader.refreshGlobalContext(this._resourceLoader, baseOptions);
		const prompt = { ...baseOptions, sections: { ...baseOptions.sections } };
		refreshPersistentPrompt(prompt, this);
		const generatedGuidance = prompt.sections.persistent_mode;
		const selectedToolsBefore = baseOptions.selectedTools;
		const result = await this._extensionRunner.emitBeforeAgentStart(trigger, prompt);
		this._persistentPromptOverridden = result.systemPromptOptions.sections.persistent_mode !== generatedGuidance;
		// Handlers may edit event.systemPromptOptions.selectedTools or call setActiveTools(),
		// which updates the live loadout instead. An explicit edit wins; otherwise the live
		// loadout is authoritative, so a setActiveTools() call is not undone here.
		const handlerEditedTools =
			result.systemPromptOptions.selectedTools.length !== selectedToolsBefore.length ||
			result.systemPromptOptions.selectedTools.some((name, index) => name !== selectedToolsBefore[index]);
		if (handlerEditedTools) this._recordToolDeselections(result.systemPromptOptions.selectedTools);
		else result.systemPromptOptions.selectedTools = this.getActiveToolNames();

		const messages: AgentMessage[] = [];
		if (trigger.messageType === "custom") {
			if (!queuedTrigger) messages.push(trigger.message);
		} else {
			// Normalize images after before_agent_start so extension-driven model selection
			// determines the resize profile used for the request and history.
			const content = await this._normalizePromptImages([
				{ type: "text", text: trigger.prompt },
				...(trigger.attachments ?? trigger.images ?? []),
			]);
			messages.push({ role: "user", content, timestamp: Date.now(), origin: trigger.origin });
		}
		if (!this._warnedUnavailableSavedMcpTools) {
			const missingMcpTools = this._pendingSavedMcpTools();
			if (missingMcpTools.length > 0) {
				this._warnedUnavailableSavedMcpTools = true;
				const message = `Saved MCP tools unavailable: ${missingMcpTools.join(", ")}. Continuing with available tools.`;
				if (this._extensionUIContext) this._extensionUIContext.notify(message, "warning");
				else console.warn(message);
			}
		}
		// Inject any pending "nextTurn" messages as context alongside the starting message
		messages.push(...this._pendingNextTurnMessages);
		this._pendingNextTurnMessages = [];
		for (const msg of result.messages) {
			messages.push({
				role: "custom",
				customType: msg.customType,
				// Untyped extensions can pass null/missing content; normalize at ingestion.
				content: msg.content ?? [],
				display: msg.display,
				details: msg.details,
				origin: msg.origin,
				timestamp: Date.now(),
			});
		}
		const updateMessage = this._preparePromptAndToolLoadout(result.systemPromptOptions);
		this._runSystemPromptOptions = result.systemPromptOptions;
		this._runContextFilesReplaced = result.contextFilesReplaced;
		if (updateMessage) messages.unshift(updateMessage);
		return messages;
	}

	private async _handlePostAgentRun(): Promise<boolean> {
		const response = this._lastAssistantResponse;
		this._lastAssistantResponse = undefined;
		if (!response) return this.agent.hasQueuedMessages();
		const { message } = response;
		const sameSelection = response.selection === this.model;
		const completedModel = sameSelection ? response.model : undefined;
		if (!sameSelection) {
			this._requestModel = undefined;
		}

		if (this._isRetryableError(message) && (await this._prepareRetry(message))) {
			this._failedResponse = message;
			return true;
		}
		if (this._agentRunAbortRequested) return false;

		if (message.stopReason === "error" && this._retryAttempt > 0) {
			this._emitRetryEnded("failed", message.errorMessage);
		}

		if (await this._checkCompaction(message, true, completedModel)) {
			return !this._agentRunAbortRequested;
		}

		if (message.stopReason === "length" && this._retryAttempt > 0 && !this._agentRunAbortRequested) {
			this._emitRetryEnded("failed", formatTruncatedResponseNotice(message));
		}

		// The low-level loop drains both queues before agent_end. Messages queued by
		// agent_end handlers require a fresh run before pre-settlement handlers fire.
		return !this._agentRunAbortRequested && this.agent.hasQueuedMessages();
	}

	private async _runBeforeSettleBoundary(deadline: "active" | "expired"): Promise<"auto" | "queued" | undefined> {
		if (deadline !== "expired" && this.agent.hasQueuedMessages()) return "queued";
		if (!this._extensionRunner.hasHandlers("agent_before_settle")) return;
		const requestedContinue = await this._dispatchBoundary({
			type: "agent_before_settle",
			outcome: this._lastActivityOutcome,
		});
		this._flushPendingCustomMessages();
		if (
			deadline === "expired" ||
			this._agentRunAbortRequested ||
			!(requestedContinue || this.agent.hasQueuedMessages())
		)
			return;
		if (!this._buildBoundaryContext([], "agent_before_settle").canContinue) {
			if (requestedContinue) this._reportInvalidBoundaryContinuation("agent_before_settle");
			return;
		}
		return requestedContinue ? "auto" : "queued";
	}

	private _trackQueuedImages(message: UserMessage): void {
		if (typeof message.content !== "string" && message.content.some((part) => part.type === "image")) {
			this._queuedImages.add(message);
		}
	}

	private async _prepareSteering(
		messages: readonly UserMessage[],
		model: Model<Api>,
		signal?: AbortSignal,
	): Promise<UserMessage[] | undefined> {
		const prepared = messages.slice();
		let hasMedia = false;
		for (const [index, message] of messages.entries()) {
			const { content } = message;
			if (typeof content === "string" || !content.some((part) => part.type !== "text")) continue;
			hasMedia = true;
			// Keep the original editable until the transport takes ownership, and reusable on rejection.
			prepared[index] = { ...message, content: await this._normalizePromptImages(content, model, signal) };
		}
		if (!hasMedia) return prepared;
		// A steer has no separate media projection. If fitting would change the journal copy,
		// let the regular request path send the fitted input while preserving the original in history.
		const context = normalizeContext({ messages: prepared });
		return (await fitContextImagesToRequestLimit(model, context, undefined, signal)) === context
			? prepared
			: undefined;
	}

	private async _normalizePromptImages(
		content: InputContent[],
		model = this._limitsModel(),
		signal?: AbortSignal,
	): Promise<InputContent[]> {
		if (!content.some((part) => part.type === "image")) return content;
		const normalized: InputContent[] = [];
		const hints: string[] = [];
		for (const part of content) {
			if (part.type !== "image") {
				normalized.push(part);
				continue;
			}
			const processed = await processImage(Buffer.from(part.data, "base64"), part.mimeType, {
				autoResizeImages: this.settingsManager.getImageAutoResize(),
				resizeOptions: model?.inputLimits?.images?.resize,
				signal,
			});
			if (!processed.ok) {
				hints.push(processed.message);
				continue;
			}
			normalized.push({ type: "image", data: processed.data, mimeType: processed.mimeType });
			hints.push(...processed.hints);
		}
		if (hints.length > 0) {
			const first = normalized[0];
			const text = hints.join("\n");
			if (first?.type === "text") normalized[0] = { ...first, text: `${first.text}\n\n${text}` };
			else normalized.unshift({ type: "text", text });
		}
		return normalized;
	}

	/**
	 * Send a prompt to the agent.
	 * - Handles extension commands (registered via pi.registerCommand) immediately, even during streaming
	 * - Expands file-based prompt templates by default
	 * - During streaming or manual compaction, queues based on streamingBehavior, including when
	 *   another prompt starts a run while this one is being prepared
	 * - Validates model and API key before sending (when not streaming)
	 * @throws Error if busy and rejectWhenBusy is set
	 * @throws Error if no model selected or no API key available (when not streaming)
	 */
	async prompt(text: string, options?: PromptOptions): Promise<void> {
		return this.workingSessionGate.run(() =>
			this._prompt(text, { ...options, origin: options?.origin ?? { kind: "human" } }),
		);
	}

	/** Dispatch a non-builtin slash command from the TUI. Never send an unrecognized command as a prompt. */
	runPromptCommand(text: string, sender?: { origin?: MessageOrigin }): Promise<SlashCommandResult> {
		if (!/^\/\S/.test(text)) return Promise.resolve({ kind: "rejected", detail: "Expected a slash command." });
		const { promise, resolve } = Promise.withResolvers<SlashCommandResult>();
		const rejected = () => resolve({ kind: "rejected", detail: "Could not submit the prompt." });
		const options: DispatchPromptOptions = {
			origin: sender?.origin,
			command: { kind: "invocation", runner: this._extensionRunner, report: resolve },
			streamingBehavior: "steer",
			preflightResult: (disposition) => resolve({ kind: disposition === "handled" ? "handled" : "submitted" }),
			preflightRejected: rejected,
		};
		void this.prompt(text, options).catch(rejected);
		return promise;
	}

	private async _prompt(
		text: string,
		options?: DispatchPromptOptions,
		generation = this._sessionAbortGeneration,
	): Promise<void> {
		const runner = this._extensionRunner;
		this._assertPromptNotCancelled(generation);
		if (this._settledEmission && this._compactionInputGeneration() === undefined) {
			this._deferTurn(runner, {
				kind: "prompt",
				action: () => this.workingSessionGate.run(() => this._prompt(text, options, generation)),
				onError: options?.preflightRejected,
			});
			return;
		}
		const expandPromptTemplates = options?.expandPromptTemplates ?? true;
		const preflightResult = options?.preflightResult;
		const command = options?.command;
		// A deferred invocation cannot be resolved against another runner's commands.
		if (command?.kind === "invocation") this.workingSessionGate.admitTurn(command.runner);
		// Handle extension commands first (execute immediately, even during streaming)
		// Extension commands manage their own LLM interaction via pi.sendMessage()
		if (expandPromptTemplates && command?.kind !== "expanded" && text.startsWith("/")) {
			const handled = await this._tryExecuteExtensionCommand(text, options?.origin, command?.report);
			if (handled) {
				// Extension command executed, no prompt to send
				preflightResult?.("handled");
				return;
			}
		}
		this._assertPromptNotCancelled(generation);

		this.workingSessionGate.admitTurn(runner);
		if (command?.kind === "invocation") {
			// Resolve before acknowledging a queue, but let input hooks see the original invocation.
			const expanded = this._expandPromptCommand(text);
			if (!expanded?.trim()) {
				command.report({ kind: "rejected", detail: "Unknown or unavailable command." });
				return;
			}
			options = { ...options, command: { kind: "expanded", text: expanded } };
		}
		if (this._branchSummaryAbortController !== undefined) {
			throw new Error(COMPACTION_PROMPT_ERROR);
		}
		if (this._holdCompactionPrompt(text, options)) return;

		// Hold the current context through async input hooks so tree navigation cannot start (#9154).
		this._promptPreflightCount++;
		let prepared: PreparedPrompt | undefined;
		try {
			prepared = await this._preparePrompt(text, options);
		} finally {
			this._promptPreflightCount--;
		}
		this._assertPromptNotCancelled(generation);
		if (!prepared) {
			preflightResult?.("handled");
			return;
		}
		await this._submitPreparedPrompt(runner, prepared, options, generation);
	}

	private _assertPromptNotCancelled(generation: number): void {
		if (this._disposed || this._sessionAbortGeneration !== generation) {
			throw new DOMException("Prompt was cancelled before submission.", "AbortError");
		}
	}

	private async _submitPreparedPrompt(
		runner: ExtensionRunner,
		prepared: PreparedPrompt,
		options: DispatchPromptOptions | undefined,
		generation: number,
		dispatch?: CompactionDispatch,
	): Promise<void> {
		const signal = dispatch?.signal;
		// Recheck admission after input and auth awaits, without replaying the input hook.
		const admit = (): Promise<void> | undefined => {
			if (dispatch) {
				if (signal?.aborted || this._disposed || !this._compactionInputs.includes(dispatch.entry)) {
					return Promise.resolve();
				}
			} else {
				this._assertPromptNotCancelled(generation);
				if (this._holdCompactionPrompt(prepared.text, options, prepared)) return Promise.resolve();
			}
			if (!dispatch && this._settledEmission) {
				this._deferTurn(runner, {
					kind: "prompt",
					action: () =>
						this.workingSessionGate.run(() =>
							this._submitPreparedPrompt(this._extensionRunner, prepared, options, generation),
						),
					onError: options?.preflightRejected,
				});
				return Promise.resolve();
			}
			if (this.isStreaming || dispatch?.queueOnly) {
				if (dispatch) this._removeCompactionInput(dispatch.entry);
				return this._queuePrompt(runner, prepared, options);
			}
		};

		this._promptPreflightCount++;
		try {
			if (signal && this._settledEmission) await this._waitForSettledEmission(signal);
			const queued = admit();
			if (queued) {
				await queued;
				return;
			}
			await this._validateModelAndAuth();
		} finally {
			this._promptPreflightCount--;
		}
		if (signal && this._settledEmission) await this._waitForSettledEmission(signal);
		// No await between deciding who owns the prompt and marking a new run active.
		const queued = admit();
		if (queued) return queued;
		if (dispatch) this._removeCompactionInput(dispatch.entry);
		const run = this._startRun(
			runner,
			{
				messageType: "user",
				prompt: prepared.text,
				origin: prepared.origin,
				...eventAttachments(prepared.attachments),
			},
			{
				onStarted: () => options?.preflightResult?.("started"),
				recoverCompactionInput: !dispatch,
			},
		);
		if (dispatch) this._emitQueueUpdate();
		await run;
	}

	private async _waitForSettledEmission(signal: AbortSignal): Promise<void> {
		while (this._settledEmission) await raceWithAbortSignal(this._settledEmission.promise, signal);
	}

	private _deferTurn(runner: ExtensionRunner, deferred: DeferredSettledAction): void {
		if (!runner.isDrainingSettledHandler) this.workingSessionGate.admitTurn(runner);
		this._deferredSettledActions.push(deferred);
	}

	/**
	 * Run input hooks and expand skills and templates.
	 * Returns the expanded prompt, or undefined when an input handler handled it.
	 */
	private async _preparePrompt(text: string, options?: DispatchPromptOptions): Promise<PreparedPrompt | undefined> {
		let attachments = options?.attachments ?? options?.images;
		// Emit input before skill/template expansion.
		const input = await this._extensionRunner.emitInput(
			text,
			attachments,
			options?.source ?? "interactive",
			(this.isStreaming || this._compactionInputGeneration() !== undefined) && !options?.rejectWhenBusy
				? (options?.streamingBehavior ?? "steer")
				: undefined,
			options?.origin,
		);
		if (input.action === "handled") return undefined;
		const original = text;
		if (input.action === "transform") {
			text = input.text;
			attachments = input.attachments ?? input.images;
		}
		const command = options?.command;
		if (command?.kind === "expanded" && text === original) {
			text = command.text;
		} else if (options?.expandPromptTemplates ?? true) {
			const expanded = this._expandPromptCommand(text);
			if (command && text.trimStart().startsWith("/") && !expanded?.trim()) {
				throw new Error("Unknown or unavailable command.");
			}
			text = expanded ?? text;
		}
		return { text, attachments, origin: options?.origin };
	}

	/** Best effort only: submission still resolves and validates current credentials. */
	async prewarmForInput(): Promise<void> {
		const model = this.model;
		if (!model || this._disposed || !this.isIdle || this._prewarmInFlight || isVirtualModel(model)) return;
		this._prewarmInFlight = true;
		try {
			if (!this._modelRuntime.canPrewarmAuth(model)) return;
			const auth = await this._modelRegistry.getApiKeyAndHeaders(model);
			if (!auth.ok || this._disposed || !this.isIdle || this.model !== model || this._modelRuntime.offline) return;
			// Bedrock uses its own transport, not the session's Undici dispatcher.
			if (model.api === "bedrock-converse-stream") return;
			preconnectSessionHttp(
				{
					httpIdleTimeoutMs: this.settingsManager.getHttpIdleTimeoutMs(),
					httpProxy: this.settingsManager.getGlobalSettings().httpProxy,
				},
				auth.baseUrl ?? model.baseUrl,
			);
		} catch {
			// Report errors only on a real request.
		} finally {
			this._prewarmInFlight = false;
		}
	}

	/** Throw when no model is selected or its provider has no usable auth. */
	private async _validateModelAndAuth(): Promise<void> {
		if (!this.model) {
			throw new Error(formatNoModelSelectedMessage());
		}

		const hasConfiguredAuth =
			this._modelRuntime.hasConfiguredAuth(this.model.provider) ||
			(await this._modelRuntime.checkAuth(this.model.provider)) !== undefined;
		if (!hasConfiguredAuth) {
			const isOAuth = this._modelRuntime.isUsingOAuth(this.model.provider);
			if (isOAuth) {
				throw new Error(
					`Authentication failed for "${this.model.provider}". ` +
						`Credentials may have expired or network is unavailable. ` +
						`Run '/login ${this.model.provider}' to re-authenticate.`,
				);
			}
			throw new Error(formatNoApiKeyFoundMessage(this.model.provider));
		}
	}

	/** Queue an expanded prompt into the active run unless its caller explicitly requires idle. */
	private async _queuePrompt(
		runner: ExtensionRunner,
		prompt: PreparedPrompt,
		options: PromptOptions | undefined,
	): Promise<void> {
		if (options?.rejectWhenBusy) {
			throw new Error(
				"Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.",
			);
		}
		await this._queueUserMessage(runner, options?.streamingBehavior ?? "steer", prompt, options?.preflightResult);
	}

	/**
	 * Try to execute an extension command. Returns true if command was found and executed.
	 */
	private async _tryExecuteExtensionCommand(
		text: string,
		origin: MessageOrigin | undefined,
		report?: (result: SlashCommandResult) => void,
	): Promise<boolean> {
		// Parse command name and args
		const spaceIndex = text.indexOf(" ");
		const commandName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
		const args = spaceIndex === -1 ? "" : text.slice(spaceIndex + 1);

		const command = this._extensionRunner.getCommand(commandName);
		if (!command) return false;

		// Get command context from extension runner (includes session control methods)
		const ctx = this._extensionRunner.createCommandContext();
		ctx.inputOrigin = origin;
		if (report) ctx.reportCommandResult = report;

		try {
			await command.handler(args, ctx);
			return true;
		} catch (err) {
			// Emit error via extension runner
			this._extensionRunner.emitError({
				extensionPath: `command:${commandName}`,
				event: "command",
				error: err instanceof Error ? err.message : String(err),
			});
			return true;
		}
	}

	private _expandPromptCommand(text: string): string | undefined {
		if (!text.startsWith("/skill:")) return tryExpandPromptTemplate(text, this.promptTemplates);

		const spaceIndex = text.indexOf(" ");
		const skillName = spaceIndex === -1 ? text.slice(7) : text.slice(7, spaceIndex);
		const args = spaceIndex === -1 ? "" : text.slice(spaceIndex + 1).trim();

		const skill = this.resourceLoader.getSkills().skills.find((s) => s.name === skillName);
		if (!skill) return tryExpandPromptTemplate(text, this.promptTemplates);

		try {
			const content = readFileSync(skill.filePath, "utf-8");
			const body = stripFrontmatter(content).trim();
			const skillBlock = `<skill name="${skill.name}" location="${skill.filePath}">\nReferences are relative to ${skill.baseDir}.\n\n${body}\n</skill>`;
			return args ? `${skillBlock}\n\n${args}` : skillBlock;
		} catch (err) {
			// Emit error like extension commands do
			this._extensionRunner.emitError({
				extensionPath: skill.filePath,
				event: "skill_expansion",
				error: err instanceof Error ? err.message : String(err),
			});
			return undefined;
		}
	}

	private async _queueUserInput(
		text: string,
		attachments: MediaContent[] | undefined,
		behavior: "steer" | "followUp",
		input?: UserInputOptions,
	): Promise<QueuedInputDisposition> {
		const runner = this._extensionRunner;
		if (text.startsWith("/")) {
			this._throwIfExtensionCommand(text);
		}

		const options: PromptOptions = {
			attachments,
			...input,
			origin: input?.origin ?? { kind: "human" },
			streamingBehavior: behavior,
		};
		const generation = this._sessionAbortGeneration;
		const hold = this._compactionInputGeneration();
		if (hold !== undefined) {
			this.workingSessionGate.admitTurn(runner);
			this._queueCompactionPrompt(text, options, hold, { queueOnly: true });
			return "queued";
		}
		const prepared = await this._preparePrompt(text, options);
		this._assertPromptNotCancelled(generation);
		if (!prepared) return "handled";
		const lateHold = this._compactionInputGeneration();
		if (lateHold !== undefined) {
			this.workingSessionGate.admitTurn(runner);
			this._queueCompactionPrompt(prepared.text, options, lateHold, { prepared, queueOnly: true });
			return "queued";
		}
		await this._queueUserMessage(runner, behavior, prepared);
		return "queued";
	}

	/**
	 * Queue a steering message while the agent is running.
	 * Submitted during generation when supported, otherwise delivered after the current tool batch.
	 * Expands skill commands and prompt templates. Errors on extension commands.
	 * @param attachments Optional ordered media to include with the message
	 * @param options Input source; defaults to interactive
	 * @throws Error if text is an extension command
	 */
	async steer(
		text: string,
		attachments?: MediaContent[],
		options?: UserInputOptions,
	): Promise<QueuedInputDisposition> {
		return this.workingSessionGate.run(() => this._queueUserInput(text, attachments, "steer", options));
	}

	/**
	 * Queue a follow-up message to be processed after the agent finishes.
	 * Delivered only when agent has no more tool calls or steering messages.
	 * Expands skill commands and prompt templates. Errors on extension commands.
	 * @param attachments Optional ordered media to include with the message
	 * @param options Input source; defaults to interactive
	 * @throws Error if text is an extension command
	 */
	async followUp(
		text: string,
		attachments?: MediaContent[],
		options?: UserInputOptions,
	): Promise<QueuedInputDisposition> {
		return this.workingSessionGate.run(() => this._queueUserInput(text, attachments, "followUp", options));
	}

	/** Queue already expanded input only if the runner that handled it is still live. */
	private async _queueUserMessage(
		runner: ExtensionRunner,
		behavior: "steer" | "followUp",
		{ text, attachments = [], origin }: PreparedPrompt,
		preflightResult?: PromptOptions["preflightResult"],
	): Promise<void> {
		this.workingSessionGate.admitTurn(runner);
		const queue = behavior === "steer" ? this._steeringMessages : this._followUpMessages;
		const message: UserMessage = {
			role: "user",
			content: [{ type: "text", text }, ...attachments],
			timestamp: Date.now(),
			origin,
		};
		queue.set(message, text);
		this._trackQueuedImages(message);
		this.agent[behavior](message);
		this._emitQueueUpdate(preflightResult);
	}

	private _compactionInputGeneration(): number | undefined {
		if (this._manualCompaction?.active) return this._manualCompaction.generation;
		if (this._startingManualCompactions > 0) return this._sessionAbortGeneration;
		if (this._compactionFlushAbortController?.signal.aborted === false) return this._sessionAbortGeneration;
	}

	private _holdCompactionPrompt(
		text: string,
		options: DispatchPromptOptions | undefined,
		prepared?: PreparedPrompt,
	): boolean {
		const generation = this._compactionInputGeneration();
		if (generation === undefined) return false;
		if (options?.rejectWhenBusy) throw new Error(COMPACTION_PROMPT_ERROR);
		this._queueCompactionPrompt(text, options, generation, { prepared });
		return true;
	}

	private _queueCompactionPrompt(
		text: string,
		options: DispatchPromptOptions | undefined,
		generation: number,
		state?: { prepared?: PreparedPrompt; queueOnly?: boolean },
	): void {
		this._compactionInputs.push({
			kind: "user",
			generation,
			text,
			options: {
				streamingBehavior: options?.streamingBehavior ?? "steer",
				attachments: state?.prepared ? state.prepared.attachments : (options?.attachments ?? options?.images),
				source: options?.source,
				origin: state?.prepared?.origin ?? options?.origin,
				expandPromptTemplates: options?.expandPromptTemplates,
				command: options?.command?.kind === "expanded" ? options.command : undefined,
			},
			prepared: state?.prepared !== undefined,
			queueOnly: state?.queueOnly,
		});
		this._emitQueueUpdate(options?.preflightResult);
	}

	/** @internal Transfer prompts already buffered by the editor, ahead of new manual-compaction input. */
	adoptManualCompactionPrompts(prompts: readonly (QueuedPrompt & { mode: "steer" | "followUp" })[]): void {
		this.workingSessionGate.beforeMutation();
		const generation = this._manualCompaction?.generation;
		if (generation === undefined || prompts.length === 0) return;
		this._compactionInputs.unshift(
			...prompts.map(({ text, attachments, images, mode, origin }) => ({
				kind: "user" as const,
				generation,
				text,
				options: {
					attachments: attachments ?? images,
					streamingBehavior: mode,
					origin: origin ?? { kind: "unknown" },
				},
			})),
		);
		this._emitQueueUpdate();
	}

	/**
	 * Reserve the queued work across `compaction_end`, preventing a microtask idle flicker
	 * before the queued prompt starts.
	 */
	private _reserveCompactionPromptFlush(abortGeneration?: number): AbortController | undefined {
		if (this._disposed || this._startingManualCompactions > 0) return undefined;
		if (this._compactionFlushAbortController !== undefined) return undefined;
		if (abortGeneration !== undefined && this._sessionAbortGeneration !== abortGeneration) return undefined;
		if (
			!this._compactionInputs.some((entry) => abortGeneration === undefined || entry.generation === abortGeneration)
		)
			return undefined;
		const controller = new AbortController();
		this._compactionFlushAbortController = controller;
		return controller;
	}

	/** Drain queued compaction prompts after `compaction_end`, always releasing any flush hold. */
	private _releaseCompactionPromptFlush(controller: AbortController | undefined, abortGeneration: number): void {
		const canFlush =
			this._compactionInputs.length > 0 &&
			!this._disposed &&
			!controller?.signal.aborted &&
			this._sessionAbortGeneration === abortGeneration &&
			this._startingManualCompactions === 0 &&
			this._manualCompaction === undefined &&
			this._branchSummaryAbortController === undefined;
		if (canFlush) {
			const flushController = controller ?? this._reserveCompactionPromptFlush(abortGeneration);
			if (flushController) {
				void this._flushCompactionPrompts(flushController, abortGeneration);
				return;
			}
		}
		if (this._compactionInputs.length > 0 && this._disposed) {
			this._compactionInputs = [];
			this._emitQueueUpdate();
		}
		if (controller && this._compactionFlushAbortController === controller) {
			this._compactionFlushAbortController = undefined;
			this._resolveIdleWaitIfIdle();
		}
	}

	private _reportCompactionInputError(entry: CompactionInput, error: unknown): void {
		this._extensionRunner.emitError({
			extensionPath: "<runtime>",
			event:
				entry.kind === "custom"
					? "send_message"
					: entry.options.source === "extension"
						? "send_user_message"
						: "prompt",
			error: error instanceof Error ? error.message : String(error),
			stack: error instanceof Error ? error.stack : undefined,
		});
	}

	private _removeCompactionInput(entry: CompactionInput): boolean {
		const index = this._compactionInputs.indexOf(entry);
		if (index === -1) return false;
		this._compactionInputs.splice(index, 1);
		return true;
	}

	private _prepareCompactionInput(entry: CompactionUserInput): Promise<PreparedPrompt | undefined> {
		if (entry.prepared) {
			return Promise.resolve({
				text: entry.text,
				attachments: entry.options.attachments,
				origin: entry.options.origin,
			});
		}
		// Stop releases the foreground, but a later explicit run must join the same input hook.
		if (entry.preflight) return entry.preflight;
		this._promptPreflightCount++;
		entry.preflight = this._preparePrompt(entry.text, entry.options)
			.then((prepared) => {
				if (prepared) {
					entry.text = prepared.text;
					entry.options.attachments = prepared.attachments;
					entry.prepared = true;
				} else if (this._removeCompactionInput(entry)) {
					this._emitQueueUpdate();
				}
				return prepared;
			})
			.finally(() => {
				this._promptPreflightCount--;
				entry.preflight = undefined;
			});
		return entry.preflight;
	}

	private _prepareCompactionCustomInput(entry: CompactionCustomInput): Promise<CustomMessage> {
		if (entry.payload.kind === "prepared") return Promise.resolve(entry.payload.message);
		if (!entry.preflight) {
			entry.preflight = Promise.resolve(this._normalizeCustomMessage(entry.payload.message, entry.followUp))
				.then((message) => {
					entry.payload = { kind: "prepared", message };
					return message;
				})
				.finally(() => {
					entry.preflight = undefined;
				});
		}
		return entry.preflight;
	}

	private async _flushCompactionPrompts(controller: AbortController, generation?: number): Promise<void> {
		const { signal } = controller;
		try {
			for (;;) {
				if (this._settledEmission) await this._waitForSettledEmission(signal);
				if (
					signal.aborted ||
					this._disposed ||
					this.isManuallyCompacting ||
					this._branchSummaryAbortController !== undefined
				) {
					break;
				}
				const entry = this._compactionInputs.find(
					(entry) => generation === undefined || entry.generation === generation,
				);
				if (!entry) break;
				const preflightDone = Promise.withResolvers<void>();
				let preflightFailed = false;
				void this.workingSessionGate
					.run(async () => {
						if (entry.kind === "custom") {
							const message = await this._prepareCompactionCustomInput(entry);
							if (this._settledEmission) await this._waitForSettledEmission(signal);
							if (signal.aborted || !this._removeCompactionInput(entry)) return;
							const runner = this._extensionRunner;
							if (generation === undefined || this.isStreaming) {
								this._queueCustomMessage(runner, message, entry.followUp);
							} else {
								await this._startRun(
									runner,
									{ messageType: "custom", message },
									{ onStarted: preflightDone.resolve, customDelivery: entry.followUp ? "followUp" : "steer" },
								);
							}
							return;
						}
						const dispatch = { signal, entry, queueOnly: generation === undefined || entry.queueOnly === true };
						const prepared = await this._prepareCompactionInput(entry);
						if (!prepared) return;
						await this._submitPreparedPrompt(
							this._extensionRunner,
							prepared,
							{ ...entry.options, preflightResult: () => preflightDone.resolve() },
							this._sessionAbortGeneration,
							dispatch,
						);
					})
					.catch((error) => {
						if (signal.aborted) return;
						if (entry.kind === "user" && this._compactionInputs.includes(entry)) {
							// Nothing received the prompt. Leave this and its successors editable
							// rather than retrying the failed preflight or skipping ahead.
							preflightFailed = true;
							for (const pending of this._compactionInputs) {
								if (generation === undefined || pending.generation === generation)
									pending.generation = undefined;
							}
						} else {
							this._removeCompactionInput(entry);
						}
						this._reportCompactionInputError(entry, error);
					})
					.finally(() => {
						preflightDone.resolve();
					});
				// Dispatch in FIFO order without waiting for the full LLM turn.
				await raceWithAbortSignal(preflightDone.promise, signal);
				if (preflightFailed) break;
			}
		} catch (error) {
			if (!signal.aborted || error !== signal.reason) throw error;
		} finally {
			if (this._compactionFlushAbortController === controller) {
				this._compactionFlushAbortController = undefined;
			}
			this._resolveIdleWaitIfIdle();
		}
	}

	/**
	 * Throw an error if the text is an extension command.
	 */
	private _throwIfExtensionCommand(text: string): void {
		const spaceIndex = text.indexOf(" ");
		const commandName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
		const command = this._extensionRunner.getCommand(commandName);

		if (command) {
			throw new Error(
				`Extension command "/${commandName}" cannot be queued. Use prompt() or execute the command when not streaming.`,
			);
		}
	}

	/**
	 * Send a custom message to the session. Creates a CustomMessageEntry.
	 *
	 * Handles four cases:
	 * - Streaming: queues message, processed when loop pulls from queue
	 * - Streaming + triggerTurn false: appended to state/session once the current turn ends
	 * - Not streaming + triggerTurn: appends to state/session, starts new turn
	 * - Not streaming + no trigger: appends to state/session, no turn
	 *
	 * @param message Custom message with customType, content, display, details
	 * @param options.triggerTurn If true and not streaming, triggers a new LLM turn
	 * @param options.deliverAs Delivery mode: "steer", "followUp", or "nextTurn"
	 */
	async sendCustomMessage<T = unknown>(message: CustomMessageInput<T>, options?: CustomMessageOptions): Promise<void> {
		return this.workingSessionGate.run(() =>
			this._sendCustomMessage({ ...message, origin: message.origin ?? { kind: "extension" } }, options),
		);
	}

	private async _sendCustomMessage<T = unknown>(
		message: CustomMessageInput<T>,
		options?: CustomMessageOptions,
		handoff?: () => void,
	): Promise<void> {
		const runner = this._extensionRunner;
		const wakes = options?.triggerTurn && options.deliverAs !== "nextTurn";
		const followUp = options?.deliverAs === "followUp";
		const generation = this._sessionAbortGeneration;
		const hold = wakes ? this._compactionInputGeneration() : undefined;
		if (hold !== undefined) {
			this.workingSessionGate.admitTurn(runner);
			this._compactionInputs.push({
				kind: "custom",
				generation: hold,
				followUp,
				payload: { kind: "draft", message: { ...message, content: message.content ?? [] } },
			});
			handoff?.();
			return;
		}
		// Extension sends are fire-and-forget. Record the wake before image processing
		// can outlive the handler that owns it, and normalize just once at delivery.
		if (wakes && this._settledEmission && !this.isStreaming) {
			this._deferTurn(runner, {
				kind: "custom",
				message,
				action: (take) => this.workingSessionGate.run(() => this._sendCustomMessage(message, options, take)),
			});
			handoff?.();
			return;
		}
		const preparation = this._normalizeCustomMessage(message, followUp);
		const appMessage = preparation instanceof Promise ? await preparation : preparation;
		if (this._disposed) return;
		// Media preparation may have started before manual compaction or Stop took ownership.
		if (wakes) {
			const lateHold = generation !== this._sessionAbortGeneration ? generation : this._compactionInputGeneration();
			if (lateHold !== undefined) {
				this.workingSessionGate.admitTurn(runner);
				this._compactionInputs.push({
					kind: "custom",
					generation: lateHold,
					followUp,
					payload: { kind: "prepared", message: appMessage },
				});
				handoff?.();
				return;
			}
		}
		handoff?.();
		await this._deliverCustomMessage(runner, appMessage, options);
	}

	private _normalizeCustomMessage<T>(
		message: CustomMessageInput<T>,
		followUp: boolean,
	): CustomMessage<T> | Promise<CustomMessage<T>> {
		const create = (content: CustomMessage["content"]): CustomMessage<T> => ({
			role: "custom",
			customType: message.customType,
			content,
			display: message.display,
			details: message.details,
			origin: message.origin,
			timestamp: Date.now(),
			...(followUp && message.followUpKey ? { followUpKey: message.followUpKey } : {}),
		});
		// Untyped extensions can pass null/missing content; normalize at ingestion.
		const raw = message.content ?? [];
		return Array.isArray(raw) ? this._normalizeImages(raw).then(create) : create(raw);
	}

	private _queueCustomMessage(runner: ExtensionRunner, appMessage: CustomMessage, followUp: boolean): void {
		this.workingSessionGate.admitTurn(runner);
		if (followUp) this.agent.followUp(appMessage);
		else this.agent.steer(appMessage);
	}

	/** Admit normalized messages synchronously, returning the lifetime of any run they start. */
	private async _deliverCustomMessage(
		runner: ExtensionRunner,
		appMessage: CustomMessage,
		options?: CustomMessageOptions,
	): Promise<void> {
		if (options?.deliverAs === "nextTurn") {
			this.workingSessionGate.admitTurn(runner);
			this._pendingNextTurnMessages.push(appMessage);
		} else if (this.isStreaming && options?.triggerTurn !== false) {
			this._queueCustomMessage(runner, appMessage, options?.deliverAs === "followUp");
		} else if (options?.triggerTurn) {
			// A streaming send may have entered settlement while normalizing its images.
			if (this._settledEmission) {
				this._deferTurn(runner, {
					kind: "custom",
					message: appMessage,
					action: (handoff) =>
						this.workingSessionGate.run(() => {
							handoff();
							return this._deliverCustomMessage(this._extensionRunner, appMessage, options);
						}),
				});
				return;
			}
			await this._startRun(
				runner,
				{ messageType: "custom", message: appMessage },
				{ customDelivery: options.deliverAs === "followUp" ? "followUp" : "steer" },
			);
		} else if (this.isStreaming) {
			// Appending now would put the message between an assistant tool call and its
			// result, which providers that validate message order reject on replay. Defer
			// to the end of the turn. Nothing is emitted yet: message events must not
			// describe messages the session tree does not contain.
			this._pendingCustomMessages.push(appMessage);
		} else {
			this._appendCustomMessage(appMessage);
		}
	}

	private _appendCustomMessage(appMessage: CustomMessage): void {
		const entryId = this.sessionManager.appendCustomMessageEntry(
			appMessage.customType,
			appMessage.content,
			appMessage.display,
			appMessage.details,
			appMessage.origin,
		);
		this._entryIdsByMessage.set(appMessage, entryId);
		this._refreshFinalizedContext();
		this._emit({ type: "message_start", message: appMessage });
		this._emit({ type: "message_end", message: appMessage });
	}

	/**
	 * Append custom messages queued while the agent was running.
	 * Called once the current turn's tool results are in agent state and session history.
	 */
	private _flushPendingCustomMessages(): void {
		if (this._pendingCustomMessages.length === 0) return;

		const pending = this._pendingCustomMessages;
		this._pendingCustomMessages = [];
		for (const appMessage of pending) {
			this._appendCustomMessage(appMessage);
		}
	}

	/**
	 * Send a user message to the agent. Always triggers a turn.
	 * When the agent is busy, defaults to steering. Use deliverAs for an explicit follow-up.
	 *
	 * @param content User message content (string or content array)
	 * @param options.deliverAs Delivery mode when streaming: "steer" or "followUp"
	 * @param options.expandPromptTemplates Whether to dispatch extension commands and expand skill commands and prompt templates. Default: false.
	 */
	async sendUserMessage(
		content: string | InputContent[],
		options?: Parameters<ReplacedSessionContext["sendUserMessage"]>[1],
	): Promise<void> {
		await this._sendUserMessage(content, options);
	}

	private async _sendUserMessage(...[content, options]: Parameters<SendUserMessageHandler>): Promise<void> {
		const attachments = typeof content === "string" ? undefined : content.filter((part) => part.type !== "text");
		const onResult = options?.onResult;
		let reported = false;
		const report = (disposition: PromptDisposition | "rejected"): void => {
			if (reported) return;
			reported = true;
			onResult?.(disposition);
		};
		const prompt: DispatchPromptOptions = {
			expandPromptTemplates: options?.expandPromptTemplates ?? false,
			streamingBehavior: options?.deliverAs,
			rejectWhenBusy: options?.rejectWhenBusy,
			attachments: attachments?.length ? attachments : undefined,
			source: "extension",
			origin: options?.origin ?? { kind: "extension" },
			preflightResult: report,
			preflightRejected: () => report("rejected"),
		};
		try {
			await this.prompt(contentText(content), prompt);
		} catch (error) {
			report("rejected");
			throw error;
		}
	}

	/** Clear both queues and return the prompt text. Editor recovery clears only human input. */
	clearQueue(scope: "all" | "user" = "all"): { steering: string[]; followUp: string[] } {
		this.workingSessionGate.beforeMutation();
		const queues = this.agent.getQueuedMessages();
		const { steering, followUp } = this._getQueuedUserPrompts(queues);
		const removes = (input: { origin?: MessageOrigin }) => scope === "all" || isHumanInput(input);
		for (const message of queues.steering) {
			if (message.role === "user" && removes(message)) this._steeringMessages.delete(message);
		}
		for (const message of queues.followUp) {
			if (message.role === "user" && removes(message)) this._followUpMessages.delete(message);
		}
		this._compactionInputs =
			scope === "user"
				? this._compactionInputs.filter((entry) => entry.kind === "custom" || !isHumanInput(entry.options))
				: [];
		if (scope === "user") this.agent.clearQueuedUserMessages(isHumanInput);
		else this.agent.clearAllQueues();
		this._emitQueueUpdate();
		return {
			steering: steering.filter(removes).map(({ text }) => text),
			followUp: followUp.filter(removes).map(({ text }) => text),
		};
	}

	/** Number of pending messages (includes both steering and follow-up) */
	get pendingMessageCount(): number {
		return (
			this._steeringMessages.size +
			this._followUpMessages.size +
			this._compactionInputs.filter(({ kind }) => kind === "user").length
		);
	}

	/** Whether any queued messages, deferred custom messages, or deferred settled turns are waiting. */
	get hasPendingMessages(): boolean {
		if (
			this.pendingMessageCount > 0 ||
			this._compactionInputs.length > 0 ||
			this.agent.hasQueuedMessages() ||
			this._pendingCustomMessages.length > 0 ||
			this._deferredSettledActions.length > 0
		) {
			return true;
		}
		for (const batch of this._settledBatches) {
			if (batch.next < batch.actions.length) return true;
		}
		return false;
	}

	/** Context waiting for a future user prompt is not persisted until that prompt arrives. */
	get hasPendingNextTurnMessages(): boolean {
		return this._pendingNextTurnMessages.length > 0;
	}

	/** Sent to a running response, but not yet committed to the transcript or available for editing. */
	getSubmittedSteeringPrompts(): QueuedPrompt[] {
		return userPrompts(this.agent.submittedSteering);
	}

	/** Editable user input, including attachments and prompts held during manual compaction. */
	getQueuedUserPrompts(): { steering: QueuedPrompt[]; followUp: QueuedPrompt[] } {
		return this._getQueuedUserPrompts(this.agent.getQueuedMessages());
	}

	private _getQueuedUserPrompts(queues: ReturnType<Agent["getQueuedMessages"]>): {
		steering: QueuedPrompt[];
		followUp: QueuedPrompt[];
	} {
		const steering = userPrompts(queues.steering);
		const followUp = userPrompts(queues.followUp);
		for (const entry of this._compactionInputs) {
			if (entry.kind !== "user") continue;
			const { text, options } = entry;
			(options.streamingBehavior === "steer" ? steering : followUp).push({
				text,
				...promptAttachments(options.attachments),
				origin: options.origin,
			});
		}
		return { steering, followUp };
	}

	/** Get pending steering messages (read-only) */
	getSteeringMessages(): readonly string[] {
		return [
			...this._steeringMessages.values(),
			...this._compactionInputs.flatMap((entry) =>
				entry.kind === "user" && entry.options.streamingBehavior === "steer" ? [entry.text] : [],
			),
		];
	}

	/** Get pending follow-up messages (read-only) */
	getFollowUpMessages(): readonly string[] {
		return [
			...this._followUpMessages.values(),
			...this._compactionInputs.flatMap((entry) =>
				entry.kind === "user" && entry.options.streamingBehavior === "followUp" ? [entry.text] : [],
			),
		];
	}

	get resourceLoader(): ResourceLoader {
		return this._resourceLoader;
	}

	get cwd(): string {
		return this._cwd;
	}

	get agentDir(): string {
		return this._agentDir;
	}

	/** Active execution working directory for this session branch (defaults to `cwd`). */
	get executionCwd(): string {
		return resolveSessionExecutionCwd(this.sessionManager, this._cwd, this._resourceLoader.getEventBus?.());
	}

	/**
	 * Abort current operation and wait for agent to become idle.
	 * An editor can reclaim selected prompts or live submissions returned to the queues during cancellation.
	 */
	async abort(reclaimPrompts?: (prompts: QueuedPrompt[]) => void): Promise<void> {
		const selected = reclaimPrompts && this.agent.getSelectedUserMessages();
		const submitted = reclaimPrompts ? this.agent.submittedSteering : [];
		// Bash is cancelled separately. If it was cancelled too, join its result before returning.
		const cancelledBash = [...this._bashRuns].flatMap(([controller, settled]) =>
			controller.signal.aborted ? [settled] : [],
		);
		this._abortForeground(true);
		const background = this._cancelBackgroundRuns("Session aborted");
		if (reclaimPrompts && selected && (submitted.length || selected.followUp.length || selected.steering.length)) {
			// Let the stream settle first: a successor already in flight can still commit its input.
			// Only withdraw the original identities, never anything queued after the interrupt.
			await this.agent.waitForIdle();
			const reclaimSteering = (message: UserMessage) => {
				if (!isHumanInput(message) || !this.agent.removeSteering(message)) return false;
				this._steeringMessages.delete(message);
				return true;
			};
			const restored = [
				...submitted.filter(reclaimSteering),
				// When both lanes have a selection, the follow-up was selected before later steering.
				...selected.followUp.filter((message) => {
					if (!isHumanInput(message) || !this.agent.removeFollowUp(message)) return false;
					this._followUpMessages.delete(message);
					return true;
				}),
				...selected.steering.filter(reclaimSteering),
			];
			if (restored.length) {
				reclaimPrompts(userPrompts(restored));
				this._emitQueueUpdate();
			}
		}
		await Promise.all([background, ...cancelledBash]);
		// A session switch can retire a runner whose settled handler is still waiting on it.
		await this._waitForIdle("foreground");
	}

	private _abortForeground(stop = false): void {
		this.workingSessionGate.beforeMutation();
		if (stop) this._sessionAbortGeneration++;
		this._compactionFlushAbortController?.abort();
		this._agentRunAbortController?.abort();
		// Drop observers without losing the committed cut's settlement if preparation fails.
		if (this._beforeCompactedRequest !== undefined) {
			this._beforeCompactedRequest = [];
		}
		this.abortRetry();
		this.abortCompaction();
		this.abortBranchSummary();
		this.agent.abort();
	}

	/** Runtime exit cancels this capability before joining the paused agent. */
	async cancelWorkingSession(reason: string): Promise<void> {
		this.workingSessionGate.invalidate(reason);
		const reservation = this.workingSessionGate.reservation;
		if (reservation) await reservation.release();
		else if (this._workingSessionRequest) {
			this._workingSessionRequest.reject(new Error(reason));
			this._workingSessionRequest = undefined;
		}
	}

	waitForIdle(): Promise<void> {
		return this._waitForIdle("foreground");
	}

	/** Handoff must join settled handlers and admitted activity before it can capture. */
	waitForSettled(): Promise<void> {
		return this._waitForIdle("settled");
	}

	private _isIdleAt(boundary: "foreground" | "settled"): boolean {
		return this.isIdle && (boundary === "foreground" || (!this.isSettling && !this.workingSessionGate.busy));
	}

	private _waitForIdle(boundary: "foreground" | "settled"): Promise<void> {
		if (this._isIdleAt(boundary)) return Promise.resolve();
		let wait = this._idleWaits.get(boundary);
		if (!wait) {
			wait = Promise.withResolvers<void>();
			this._idleWaits.set(boundary, wait);
		}
		return wait.promise;
	}

	/**
	 * This session's background tool runs plus the work extensions report. `waitForIdle()` waits for none of it.
	 * A session that is idle, is not settling and has no background work stays idle until new input.
	 * Asking changes nothing: no save is invalidated, nothing is written and no work is touched.
	 */
	async getBackgroundWork(): Promise<BackgroundWork[]> {
		const reported = await this._extensionRunner.emitBackgroundWork();
		// The runs are read after the extensions answered, in the step that returns, so a run a
		// completion started meanwhile cannot have added one that the list misses.
		const runs = [...this._backgroundRuns.values()].map(
			(run): BackgroundWork => ({
				id: run.runId,
				description: `${run.customType} run ${run.state.status === "running" ? "is active" : "is awaiting delivery"}`,
				cancel: () => this._stopBackgroundRuns([run], "Background run cancelled"),
			}),
		);
		return [...runs, ...reported];
	}

	/** Journal usage plus external work reported on demand, without appending anything to the session. */
	async getSessionUsage(): Promise<SessionUsageReport> {
		const { sessionId, sessionFile } = this;
		const collected = await this._extensionRunner.emitSessionUsage();
		const entries = this.sessionManager.getEntries({ images: "defer" });
		if (this.sessionId !== sessionId || this.sessionFile !== sessionFile) {
			return sessionUsageReport(entries, { sources: [], errors: ["Session changed while collecting usage."] });
		}
		return sessionUsageReport(entries, collected);
	}

	/**
	 * The loaded packages and extensions whose code on disk differs from the code this session runs.
	 * The process keeps the imported code across `/new`, `/resume` and `/fork`; `reload()` imports again.
	 * Asking reads the disk and changes nothing.
	 */
	getStaleSources(): Promise<StaleSource[]> {
		return findStaleSources(this._loadedExtensions);
	}

	/** @internal The same active sources drive the managed restart watches. */
	getLoadedCodeSources() {
		return getLoadedCodeSources(this._loadedExtensions);
	}

	// =========================================================================
	// Model Management
	// =========================================================================

	private _selectModel(model: Model<Api>): void {
		// A switch that would implicitly disable persistent mode must fail before changing the model or journal.
		if (!supportsPersistentMode(model)) {
			if (this.persistentRequested) this._assertNoPendingPersistentRequest();
			if (persistentHistory(model, this.messages) === "hosted")
				throw new Error(
					"Cannot remove persistent support from a hosted window. Use /new or reset the entire context.",
				);
		}
		this.agent.state.model = model;
	}

	private async _finishModelSwitch(
		nextModel: Model<any>,
		previousModel: Model<any> | undefined,
		source: "set" | "cycle",
		thinkingLevel: ThinkingLevel,
	): Promise<void> {
		await this._modelRuntime.refreshChatGPTSignIn(nextModel);
		if (usesGoogleApiSelection(nextModel)) await this._refreshGoogleApi(nextModel);
		if (this.persistentRequested && !this.persistent) this.setPersistent(false);
		this.setThinkingLevel(thinkingLevel);
		if (!this.persistent && this._requiresHostedMode(nextModel)) {
			this.setPersistent(true);
		}
		this._syncPersistentClock();
		if (modelsAreEqual(previousModel, nextModel)) return;
		await this._extensionRunner.emit({
			type: "model_select",
			model: nextModel,
			previousModel,
			source,
		});
	}

	/**
	 * Set model directly.
	 * Validates that auth is configured and saves to the session transcript.
	 * Persists to global defaults only when options.persist is true.
	 * @throws Error if no auth is configured for the model
	 */
	async setModel(model: Model<any>, options: ModelMutationOptions = {}): Promise<void> {
		return this.workingSessionGate.run(() => this._setModel(model, options));
	}

	private async _setModel(model: Model<Api>, options: ModelMutationOptions): Promise<void> {
		const signal = this._extensionRunner.uiSignal;
		if (!(await this._modelRuntime.checkAuth(model.provider, { signal }))) {
			throw new Error(`No API key for ${model.provider}/${model.id}`);
		}
		// A reload can replace the runner while credentials are being checked.
		signal.throwIfAborted();

		const previousModel = this.model;
		const thinkingLevel = this._getThinkingLevelForModelSwitch(model);
		this._selectModel(model);
		this.sessionManager.appendModelChange(model.provider, model.id);
		if (options.persist) {
			this.settingsManager.setDefaultModelAndProvider(model.provider, model.id);
			this._addPersistedDefaultToNonEmptyScope(model);
		}

		await this._finishModelSwitch(model, previousModel, "set", thinkingLevel);
	}

	private _addPersistedDefaultToNonEmptyScope(model: Model<any>): void {
		if (this._scopedModels.length === 0) return;
		if (this._scopedModels.some((scoped) => modelsAreEqual(scoped.model, model))) return;

		this._scopedModels = [...this._scopedModels, { model }];

		const enabledModels = this.settingsManager.getEnabledModels();
		if (!enabledModels?.length) return;

		const modelReference = `${model.provider}/${model.id}`;
		if (enabledModels.some((pattern) => pattern.toLowerCase() === modelReference.toLowerCase())) return;
		this.settingsManager.setEnabledModels([...enabledModels, modelReference]);
	}

	/**
	 * Cycle to next/previous model.
	 * Uses scoped models (from --models flag) if available, otherwise all available models.
	 * @param direction - "forward" (default) or "backward"
	 * @returns The new model info, or undefined if only one model available
	 */
	async cycleModel(
		direction: "forward" | "backward" = "forward",
		options: ModelMutationOptions = {},
	): Promise<ModelCycleResult | undefined> {
		if (this._scopedModels.length > 0) {
			return this._cycleScopedModel(direction, options);
		}
		return this._cycleAvailableModel(direction, options);
	}

	private async _cycleScopedModel(
		direction: "forward" | "backward",
		options: ModelMutationOptions,
	): Promise<ModelCycleResult | undefined> {
		const availableIds = new Set(
			this._modelRuntime.getAvailableSnapshot().map((model) => `${model.provider}\0${model.id}`),
		);
		const scopedModels = this._scopedModels.filter((scoped) =>
			availableIds.has(`${scoped.model.provider}\0${scoped.model.id}`),
		);
		const currentModel = this.model;
		const currentIndex = scopedModels.findIndex((sm) => modelsAreEqual(sm.model, currentModel));
		const nextIndex = getNextCycleIndex(currentIndex, scopedModels.length, direction);
		if (nextIndex === undefined) return undefined;
		const next = scopedModels[nextIndex];
		const thinkingLevel = this._getThinkingLevelForModelSwitch(next.model, next.thinkingLevel);

		// Apply model
		this._selectModel(next.model);
		this.sessionManager.appendModelChange(next.model.provider, next.model.id);
		if (options.persist) {
			this.settingsManager.setDefaultModelAndProvider(next.model.provider, next.model.id);
			this._addPersistedDefaultToNonEmptyScope(next.model);
		}

		await this._finishModelSwitch(next.model, currentModel, "cycle", thinkingLevel);

		return { model: next.model, thinkingLevel: this.thinkingLevel, isScoped: true };
	}

	private async _cycleAvailableModel(
		direction: "forward" | "backward",
		options: ModelMutationOptions,
	): Promise<ModelCycleResult | undefined> {
		const availableModels = this._modelRuntime.getAvailableSnapshot();
		const currentModel = this.model;
		const currentIndex = availableModels.findIndex((m) => modelsAreEqual(m, currentModel));
		const nextIndex = getNextCycleIndex(currentIndex, availableModels.length, direction);
		if (nextIndex === undefined) return undefined;
		const nextModel = availableModels[nextIndex];

		const thinkingLevel = this._getThinkingLevelForModelSwitch(nextModel);
		this._selectModel(nextModel);
		this.sessionManager.appendModelChange(nextModel.provider, nextModel.id);
		if (options.persist) {
			this.settingsManager.setDefaultModelAndProvider(nextModel.provider, nextModel.id);
			this._addPersistedDefaultToNonEmptyScope(nextModel);
		}

		await this._finishModelSwitch(nextModel, currentModel, "cycle", thinkingLevel);

		return { model: nextModel, thinkingLevel: this.thinkingLevel, isScoped: false };
	}

	// =========================================================================
	// Thinking Level Management
	// =========================================================================

	/**
	 * Set thinking level.
	 * Clamps to model capabilities based on available thinking levels.
	 * Saves the clamped level to the session transcript only if the level actually changes.
	 * Persists the requested level to global defaults only when options.persist is true.
	 */
	setThinkingLevel(level: ThinkingLevel, options: ModelMutationOptions = {}): void {
		this.workingSessionGate.beforeMutation();
		const availableLevels = this.getAvailableThinkingLevels();
		const effectiveLevel = availableLevels.includes(level) ? level : this._clampThinkingLevel(level, availableLevels);

		// Only persist if actually changing
		const previousLevel = this.agent.state.thinkingLevel;
		const isChanging = effectiveLevel !== previousLevel;

		this.agent.state.thinkingLevel = effectiveLevel;

		if (options.persist) {
			this.settingsManager.setDefaultThinkingLevel(level);
		}

		if (isChanging) {
			this.sessionManager.appendThinkingLevelChange(effectiveLevel);
			this._emit({ type: "thinking_level_changed", level: effectiveLevel });
			void this._extensionRunner.emit({
				type: "thinking_level_select",
				level: effectiveLevel,
				previousLevel,
			});
		}
	}

	/**
	 * Cycle to next thinking level.
	 * @returns New level, or undefined if model doesn't support thinking
	 */
	cycleThinkingLevel(options: ModelMutationOptions = {}): ThinkingLevel | undefined {
		if (!this.supportsThinking()) return undefined;

		const levels = this.getAvailableThinkingLevels();
		const currentIndex = levels.indexOf(this.thinkingLevel);
		const nextIndex = (currentIndex + 1) % levels.length;
		const nextLevel = levels[nextIndex];

		this.setThinkingLevel(nextLevel, options);
		return nextLevel;
	}

	/**
	 * Get available thinking levels for current model.
	 * The provider will clamp to what the specific model supports internally.
	 */
	getAvailableThinkingLevels(): ThinkingLevel[] {
		if (!this.model) return [...THINKING_LEVEL_OPTIONS];
		return getSupportedThinkingLevels(this.model) as ThinkingLevel[];
	}

	/**
	 * Check if current model supports thinking/reasoning.
	 */
	supportsThinking(): boolean {
		return !!this.model?.reasoning;
	}

	private _getThinkingLevelForModelSwitch(targetModel?: Model<any>, explicitLevel?: ThinkingLevel): ThinkingLevel {
		if (explicitLevel !== undefined) {
			return explicitLevel;
		}
		// Per-model default takes priority when switching to a model that has one
		if (targetModel) {
			const perModel = this.settingsManager.getModelThinkingLevel(targetModel.provider, targetModel.id);
			if (perModel !== undefined) {
				return perModel;
			}
		}
		return this.settingsManager.getDefaultThinkingLevel() ?? this.thinkingLevel ?? DEFAULT_THINKING_LEVEL;
	}

	private _clampThinkingLevel(level: ThinkingLevel, _availableLevels: ThinkingLevel[]): ThinkingLevel {
		return this.model ? (clampThinkingLevel(this.model, level) as ThinkingLevel) : "off";
	}

	// =========================================================================
	// Queue Mode Management
	// =========================================================================

	private syncQueueModesFromSettings(): void {
		this.agent.steeringMode = this.settingsManager.getSteeringMode();
		this.agent.followUpMode = this.settingsManager.getFollowUpMode();
	}

	/**
	 * Set steering message mode.
	 * Saves to settings.
	 */
	setSteeringMode(mode: "all" | "one-at-a-time"): void {
		this.agent.steeringMode = mode;
		this.settingsManager.setSteeringMode(mode);
	}

	/**
	 * Set follow-up message mode.
	 * Saves to settings.
	 */
	setFollowUpMode(mode: "all" | "one-at-a-time"): void {
		this.agent.followUpMode = mode;
		this.settingsManager.setFollowUpMode(mode);
	}

	// =========================================================================
	// Compaction
	// =========================================================================

	private _prepareCompaction(settings: CompactionSettings, requestModel?: Model<Api>) {
		// Hooks may retain and mutate a complete branch snapshot across asynchronous work.
		const branchEntries = this._extensionRunner.hasHandlers("session_before_compact")
			? this.sessionManager.getBranch()
			: undefined;
		const pathEntries = branchEntries ?? this.sessionManager.getBranch({ images: "defer" });
		const alreadyCompacted = pathEntries.at(-1)?.type === "compaction";
		const target = requestModel ?? this._limitsModel();
		const preparation = alreadyCompacted
			? undefined
			: prepareCompaction(
					pathEntries,
					settings,
					this._hiddenDeclarations,
					this._withPendingToolChanges(
						branchEntries
							? this.sessionManager.buildSessionProjection()
							: projectionForAccounting(this.sessionManager),
						target,
					),
					target,
					requestModel ? "automatic" : "manual",
				);
		return { preparation, branchEntries, alreadyCompacted };
	}

	/** Generate Pi's built-in compaction summary for manual and automatic compaction. */
	private async _runDefaultCompaction(
		preparation: CompactionPreparation,
		model: Model<any>,
		customInstructions: string | undefined,
		signal: AbortSignal,
		reason: "manual" | "threshold" | "overflow",
	): Promise<CompactionResult> {
		// Resolve the request only when Pi summarizes itself: routing may call models or fail.
		const request = await this._getSummarizationRequestAuth(model, signal);
		return compact(
			preparation,
			request.model,
			request.apiKey,
			request.headers,
			customInstructions,
			signal,
			request.thinkingLevel,
			this.agent.streamFunction,
			request.env,
			this.settingsManager.getRetrySettings(),
			this._summarizationRetryCallbacks({ source: "compaction", reason }),
			undefined, // sessionId
		);
	}

	private _finishManualCompaction(compaction: ManualCompaction): void {
		compaction.active = false;
		this._resolveIdleWaitIfIdle();
	}

	/**
	 * Manually compact the session context.
	 *
	 * This is the manual entry point used by `/compact`, RPC, and extensions. It is
	 * separate from automatic threshold/overflow compaction, which enters through
	 * `_checkCompaction()` and `_runAutoCompaction()`. After preparation and the
	 * `session_before_compact` hook, both paths call the lower-level `compact()`
	 * function imported from `./compaction/index.ts`, unless the hook cancels or
	 * supplies a custom result.
	 *
	 * Aborts the foreground turn without retrying it. Background tools keep running;
	 * the working session gate resumes delivery when compaction exits.
	 *
	 * @param customInstructions Optional instructions for the compaction summary
	 */
	async compact(customInstructions?: string): Promise<CompactionResult> {
		return this.workingSessionGate.run(() => this._compact(customInstructions));
	}

	private async _compact(customInstructions?: string): Promise<CompactionResult> {
		const runner = this._extensionRunner;
		this.workingSessionGate.admitTurn(runner);
		const controller = new AbortController();
		const generation = this._sessionAbortGeneration;
		const compaction = { controller, generation, active: true };
		this._startingManualCompactions++;
		try {
			this._abortForeground();
			await this._waitForIdle("foreground");
			this.workingSessionGate.admitTurn(runner);
			if (this._disposed || this._sessionAbortGeneration !== generation) throw new Error("Compaction cancelled");
			this._manualCompaction = compaction;
		} finally {
			this._startingManualCompactions--;
		}
		this._emit({ type: "compaction_start", reason: "manual" });
		let fromExtension = false;
		let cancelledByExtension = false;
		let heldPromptFlush: AbortController | undefined;
		let failure: { cause: unknown; event: Omit<SessionCompactFailedEvent, "type"> };

		try {
			const model = this.model;
			if (!model) {
				throw new Error(formatNoModelSelectedMessage());
			}

			const target = this.routedModel?.model ?? model;
			if (usesGoogleApiSelection(target)) await this._refreshGoogleApi(target, controller.signal);
			const settings = this.settingsManager.getCompactionSettings(model);
			const { preparation, branchEntries, alreadyCompacted } = this._prepareCompaction(settings);
			if (!preparation) {
				if (alreadyCompacted) {
					throw new Error("Already compacted");
				}
				throw new Error("Nothing to compact (session too small)");
			}

			let extensionCompaction: ExtensionCompactionResult | undefined;

			if (branchEntries) {
				const result = (await this._extensionRunner.emit({
					type: "session_before_compact",
					preparation,
					branchEntries,
					customInstructions,
					reason: "manual",
					willRetry: false,
					signal: controller.signal,
				})) as SessionBeforeCompactResult | undefined;

				if (result?.cancel) {
					cancelledByExtension = true;
					throw new Error("Compaction cancelled");
				}

				if (result?.compaction) {
					extensionCompaction = result.compaction;
					fromExtension = true;
				}
			}

			let summary: string;
			let firstKeptEntryId: string;
			let tokensBefore: number;
			let usage: Usage | undefined;
			let details: unknown;

			if (extensionCompaction) {
				// Extension provided compaction content
				summary = extensionCompaction.summary;
				firstKeptEntryId = extensionCompaction.firstKeptEntryId;
				tokensBefore = extensionCompaction.tokensBefore;
				usage = extensionCompaction.usage;
				details = extensionCompaction.details;
			} else {
				// Shared default summary generator, also used by automatic compaction.
				const result = await this._runDefaultCompaction(
					preparation,
					model,
					customInstructions,
					controller.signal,
					"manual",
				);
				summary = result.summary;
				firstKeptEntryId = result.firstKeptEntryId;
				tokensBefore = result.tokensBefore;
				usage = result.usage;
				details = result.details;
			}

			if (controller.signal.aborted) {
				throw new Error("Compaction cancelled");
			}

			const providerSummary = extensionCompaction?.providerSummary
				? await this._requestProviderSummary(extensionCompaction.providerSummary, firstKeptEntryId, "manual")
				: undefined;
			if (controller.signal.aborted) {
				throw new Error("Compaction cancelled");
			}
			// The block request is part of what the compaction cost, in the entry and in the result.
			usage = withProviderSummaryUsage(usage, providerSummary);
			const pruned = this._findIdleSearchLoadedTools(firstKeptEntryId);
			const compactionId = this.sessionManager.appendCompaction(
				summary,
				firstKeptEntryId,
				tokensBefore,
				details,
				fromExtension,
				usage,
				providerSummary,
				pruned,
			);
			this._refreshFinalizedContext();
			this._deactivatePrunedTools(pruned);
			const estimatedTokensAfter = estimateMessagesTokens(
				projectionForAccounting(this.sessionManager).messages,
				this._hiddenDeclarations,
				model,
			);

			await this._emitSessionCompact(compactionId, fromExtension, "manual", false);

			const compactionResult: CompactionResult = {
				summary,
				firstKeptEntryId,
				tokensBefore,
				estimatedTokensAfter,
				usage,
				details,
			};
			heldPromptFlush = this._reserveCompactionPromptFlush(generation);
			// compaction_end listeners may submit queued prompts, so expose idle state before notifying them.
			this._finishManualCompaction(compaction);
			this._emit({
				type: "compaction_end",
				reason: "manual",
				result: compactionResult,
				aborted: false,
				willRetry: false,
			});
			return compactionResult;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			const aborted = controller.signal.aborted || cancelledByExtension;
			const errorMessage = aborted ? undefined : `Compaction failed: ${message}`;
			if (!heldPromptFlush) heldPromptFlush = this._reserveCompactionPromptFlush(generation);
			this._finishManualCompaction(compaction);
			this._emit({
				type: "compaction_end",
				reason: "manual",
				result: undefined,
				aborted,
				willRetry: false,
				errorMessage,
			});
			failure = {
				cause: error,
				event: { reason: "manual", errorMessage, aborted, willRetry: false, fromExtension },
			};
		} finally {
			if (this._manualCompaction === compaction) this._manualCompaction = undefined;
			this._releaseCompactionPromptFlush(heldPromptFlush, generation);
			this._resolveIdleWaitIfIdle();
		}
		// Failure listeners may submit input or wait for foreground idle. The ordered
		// queue can drain now, while compact() still holds the handoff gate.
		await this._emitSessionCompactFailed(failure.event);
		throw failure.cause;
	}

	/**
	 * Cancel in-progress compaction (manual or auto).
	 */
	abortCompaction(): void {
		// While the block is requested the compaction content is complete: stop only the request.
		if (this._providerSummaryAbortController) {
			this._providerSummaryAbortController.abort();
			return;
		}
		this._manualCompaction?.controller.abort();
		this._autoCompactionAbortController?.abort();
	}

	/**
	 * Request a provider block through the same context hooks as a normal turn. Anthropic
	 * summarizes the request that produced the first kept reply. Responses includes the entire
	 * active window so the compactor can use retained reasoning before the prefix changes.
	 * Never throws: an outcome without a block is recorded as `reason`, and the compaction is stored
	 * without one.
	 */
	private async _requestProviderSummary(
		request: ProviderSummaryRequest,
		firstKeptEntryId: string | null,
		reason: "manual" | "threshold" | "overflow",
	): Promise<CompactionProviderSummary> {
		const model = this.model;
		const record = { provider: model?.provider ?? "", api: model?.api ?? "", model: model?.id ?? "", seconds: 0 };
		// The request that overflowed would overflow again.
		if (reason === "overflow") return { ...record, reason: "overflow" };
		const scope = model && !isVirtualModel(model) ? getProviderSummaryScope(model) : undefined;
		if (!model || !scope) return { ...record, reason: "model" };
		// A forced system prompt replaces the leading system message of every request, and a block is
		// readable only below the one it was written under.
		if (this._runSystemPromptOptions?.forceSystemPrompt !== undefined) return { ...record, reason: "prompt" };
		const projection = this.sessionManager.buildSessionProjection();
		const summarized = scope === "window" ? projection.messages : getMessagesBeforeKept(projection, firstKeptEntryId);
		if (!summarized || summarized[0]?.role !== "system" || summarized.every((message) => message.role === "system")) {
			return { ...record, reason: "cut" };
		}

		const completed = (message: AgentMessage): message is AssistantMessage =>
			message.role === "assistant" && message.stopReason !== "error" && message.stopReason !== "aborted";
		let reply: AssistantMessage | undefined;
		if (scope === "window") {
			reply = summarized.findLast(completed);
		} else {
			// Claude binds kept thinking to the request that produced the first kept reply.
			const firstKept = projection.messages[summarized.length];
			if (!firstKept || !completed(firstKept)) return { ...record, reason: "cut" };
			reply = firstKept;
		}

		const abortController = new AbortController();
		const timeoutMs = scope === "window" ? OPENAI_PROVIDER_SUMMARY_TIMEOUT_MS : PROVIDER_SUMMARY_TIMEOUT_MS;
		const timeout = AbortSignal.timeout(timeoutMs);
		const signal = AbortSignal.any([abortController.signal, timeout]);
		this._providerSummaryAbortController = abortController;
		const started = Date.now();
		const seconds = () => Math.round((Date.now() - started) / 100) / 10;
		try {
			const agent = this.agent;
			const messages = agent.transformContext ? await agent.transformContext(summarized, signal) : summarized;
			const context = normalizeContext({ messages: await agent.convertToLlm(messages) });
			// Replay settings at the end of the selected request, not later changes made while idle.
			const thinkingLevel = reply?.thinkingLevel ?? agent.state.thinkingLevel;
			const sameModelReply = reply?.provider === model.provider && reply.model === model.id ? reply : undefined;
			const serviceTier = sameModelReply?.serviceTier;
			const codex = model.api === "openai-codex-responses";
			const pinServiceTier = serviceTier !== undefined && scope === "window";
			const persistent = persistentHistory(model, summarized) === "hosted" || sameModelReply?.persistent;
			if (persistent && this._persistentProtocol(model, summarized) === "responses" && !this._allowsHostedClock())
				return { ...record, seconds: seconds(), reason: "model" };
			const stream = await agent.streamFunction(model, context, {
				...(persistent ? { persistent: true } : {}),
				reasoning: persistent || thinkingLevel === "off" ? undefined : thinkingLevel,
				...(serviceTier !== undefined && serviceTier !== "default" ? { serviceTier } : {}),
				sessionId: agent.sessionId,
				onPayload: pinServiceTier
					? async (payload, requestModel) => {
							const replacement = await agent.onPayload?.(payload, requestModel);
							const edited = replacement === undefined ? payload : replacement;
							if (edited === null || typeof edited !== "object" || Array.isArray(edited)) return edited;
							// Hooks may change the current tier. Pin only this field on the replay; Codex Standard omits it.
							const { service_tier: _tier, ...rest } = edited as Record<string, unknown>;
							return codex && serviceTier === "default" ? rest : { ...rest, service_tier: serviceTier };
						}
					: agent.onPayload,
				onResponse: agent.onResponse,
				transport: agent.transport,
				thinkingBudgets: agent.thinkingBudgets,
				maxRetries: 0,
				maxRetryDelayMs: agent.maxRetryDelayMs,
				signal,
				disableContinuation: true,
				providerSummary: request,
			});
			const message = await stream.result();
			const outcome = { ...record, seconds: seconds(), usage: message.usage };
			// A block of a request that did not end normally is not used.
			if (message.providerSummary && message.stopReason === "stop") {
				return { ...outcome, ...message.providerSummary, ...(scope === "window" ? { scope } : {}) };
			}
			if (timeout.aborted) return { ...outcome, reason: "timeout" };
			if (abortController.signal.aborted) return { ...outcome, reason: "aborted" };
			return {
				...outcome,
				reason: message.rawStopReason
					? `stop: ${message.rawStopReason}`
					: `error: ${message.errorMessage ?? "no block"}`,
			};
		} catch (error) {
			const failed = { ...record, seconds: seconds() };
			if (timeout.aborted) return { ...failed, reason: "timeout" };
			if (abortController.signal.aborted) return { ...failed, reason: "aborted" };
			return { ...failed, reason: `error: ${error instanceof Error ? error.message : String(error)}` };
		} finally {
			this._providerSummaryAbortController = undefined;
		}
	}

	/**
	 * Cancel in-progress branch summarization.
	 */
	abortBranchSummary(): void {
		this._branchSummaryAbortController?.abort();
	}

	/**
	 * Dispatch automatic compaction after `agent_end` or before prompt submission.
	 * Manual compaction does not call this method; it enters through `compact()`.
	 *
	 * Automatic cases:
	 * 1. Overflow with retry: a context-overflow error or recoverable length stop;
	 *    remove the failed assistant message, compact, and retry the turn once.
	 * 2. Overflow without retry: a successful response exceeded the configured
	 *    context window; compact but preserve the completed response.
	 * 3. Threshold without retry: valid or estimated context usage crossed the
	 *    configured threshold; compact without retrying the completed response.
	 *
	 * Each case calls `_runAutoCompaction()`. After preparation and the
	 * `session_before_compact` hook, that method calls the lower-level `compact()`
	 * function imported from `./compaction/index.ts`, unless the hook cancels or
	 * supplies a custom result.
	 *
	 * @param assistantMessage The assistant message to check
	 * @param skipAbortedCheck If false, include aborted messages (for pre-prompt check). Default: true
	 * @param completedModel The target of the completed request, when the selection has not changed
	 * @returns Whether the post-run loop should call `agent.continue()` for overflow recovery or queued messages
	 */
	private async _checkCompaction(
		assistantMessage: AssistantMessage,
		skipAbortedCheck = true,
		completedModel?: Model<Api>,
	): Promise<boolean> {
		if (!this.settingsManager.getCompactionEnabled()) return false;

		// Skip if message was aborted (user cancelled) - unless skipAbortedCheck is false
		if (skipAbortedCheck && assistantMessage.stopReason === "aborted") return false;

		// Skip overflow check if the message came from a different model.
		// This handles the case where user switched from a smaller-context model (e.g. opus)
		// to a larger-context model (e.g. codex) - the overflow error from the old model
		// shouldn't trigger compaction for the new model. Under a virtual selection, the
		// physical model that produced the message supplies the limits.
		const messageModel = this._modelForMessage(assistantMessage, completedModel);
		const sameModel = messageModel !== undefined;
		const target =
			messageModel === completedModel && completedModel ? completedModel : this._limitsModel(messageModel);
		const contextWindow = target?.contextWindow ?? 0;
		const settings = this.settingsManager.getCompactionSettings(target ?? this.model);

		// Retained responses still describe the old context. Use branch order, since a new
		// response can have the same timestamp as the compaction that preceded it.
		const branch = this.sessionManager.getBranch({ images: "defer" });
		const compactionIndex = branch.findLastIndex((entry) => entry.type === "compaction");
		const assistantEntryId = this._findPersistedMessageEntryId(assistantMessage);
		const assistantIndex = assistantEntryId ? branch.findLastIndex((entry) => entry.id === assistantEntryId) : -1;
		if (assistantIndex >= 0 && assistantIndex < compactionIndex) return false;

		// Automatic cases 1 and 2: context overflow.
		// A length stop is recoverable when output ended below the model's original desired limit,
		// independent of the configured context size or any context-clamped provider request limit.
		const hidden = this._hiddenDeclarations;
		const currentProjection = this._withPendingToolChanges(projectionForAccounting(this.sessionManager), target);
		// An unjournaled host can deliver the completed response before appending it to agent state.
		const messages = branch.length ? currentProjection.messages : this.agent.state.messages;
		const source =
			!branch.length && !messages.includes(assistantMessage) ? [...messages, assistantMessage] : messages;
		const estimate = branch.length
			? estimateProjectedContextTokens(currentProjection, hidden, target)
			: estimateContextTokens(source, hidden, target);
		const projectedAssistant =
			assistantEntryId === undefined
				? assistantMessage
				: currentProjection.entries
						.find((entry) => entry.sourceEntry.id === assistantEntryId)
						?.messages.find((message) => message.role === "assistant");
		const entriesAfterAssistant = assistantIndex >= 0 ? branch.slice(assistantIndex + 1) : [];
		const latestAssistantEdit = entriesAfterAssistant
			.filter(
				(entry): entry is ContextEditEntry => entry.type === "context_edit" && entry.targetId === assistantEntryId,
			)
			.at(-1);
		// Explicit provider failures can come from a routed API. Numeric receipts
		// also need compatible metering and an unchanged measured prefix.
		const { lastUsageIndex } = estimate;
		const assistantUsageMatchesProjection =
			sameModel && lastUsageIndex !== null && source[lastUsageIndex] === projectedAssistant;
		const explicitOverflow = assistantMessage.stopReason === "error" && isContextOverflow(assistantMessage);
		const contextOverflow =
			sameModel &&
			((explicitOverflow && latestAssistantEdit?.replacement !== null) ||
				(assistantUsageMatchesProjection && isContextOverflow(assistantMessage, contextWindow)));
		const recoverableLength =
			sameModel && projectedAssistant !== undefined && isRecoverableLength(assistantMessage, messageModel.maxTokens);
		if (contextOverflow || recoverableLength) {
			const willRetry = assistantMessage.stopReason !== "stop";

			// Case 2: the response completed successfully. Compact, but do not retry because
			// agent.continue() cannot continue from a completed assistant response.
			if (!willRetry) {
				return await this._runAutoCompaction("overflow", false, completedModel ? target : undefined);
			}

			if (this._overflowRecoveryAttempted) {
				const errorMessage = contextOverflow
					? "Context overflow recovery failed after one compact-and-retry attempt. Try reducing context or switching to a larger-context model."
					: "Truncated response recovery failed after one compact-and-retry attempt.";
				this._emit({
					type: "compaction_end",
					reason: "overflow",
					result: undefined,
					aborted: false,
					willRetry: false,
					errorMessage,
				});
				await this._emitSessionCompactFailed({
					reason: "overflow",
					errorMessage,
					aborted: false,
					willRetry: false,
					fromExtension: false,
				});
				return false;
			}

			// Persistently omit the selected final attempt before post-run recovery compaction.
			this._overflowRecoveryAttempted = true;
			this._omitRecoveryAttempt(assistantMessage);
			const retry = await this._runAutoCompaction("overflow", willRetry, target);
			if (retry) this._failedResponse = assistantMessage;
			return retry;
		}

		// A terminating tool result alone doesn't require another request. A tool
		// declaration after the reply, however, can change the next request's budget.
		const direct =
			assistantUsageMatchesProjection &&
			!currentProjection.entries.some((entry) => entry.sourceEntry.type === "context_edit") &&
			!source
				.slice(lastUsageIndex + 1)
				.some((message) => message.role === "system" && (message.toolsAdded || message.toolsRemoved));
		const contextTokens = direct ? estimate.usageTokens : estimate.tokens;
		if (shouldCompact(contextTokens, contextWindow, settings)) {
			return await this._runAutoCompaction("threshold", false, completedModel ? target : undefined);
		}
		return false;
	}

	/**
	 * Execute threshold or overflow compaction. Manual compaction uses
	 * `AgentSession.compact()` instead. Both paths call the lower-level `compact()`
	 * function imported from `./compaction/index.ts` after preparation and extension
	 * interception.
	 *
	 * @param reason Automatic trigger selected by `_checkCompaction()`
	 * @param willRetry Whether to continue the interrupted turn after overflow compaction
	 * @returns Whether the post-run loop should call `agent.continue()`
	 */
	private async _runAutoCompaction(
		reason: "overflow" | "threshold",
		willRetry: boolean,
		requestModel?: Model<Api>,
	): Promise<boolean> {
		if (this._extensionRunner.isRetiring || this.workingSessionGate.lifecycle.exiting) return false;
		const model = this.model;
		const previousRequest = this._requestModel;
		const lifecycle = this._runLifecycle;
		let abortController: AbortController | undefined;
		let started = false;
		let fromExtension = false;
		let cancelledByExtension = false;

		try {
			if (!model) {
				return false;
			}

			// Recovery may already have removed the failed assistant. Its route still
			// owns both the cut and the extension's view of the available context.
			const effectiveModel = this._limitsModel(requestModel) ?? model;
			const settings = this.settingsManager.getCompactionSettings(effectiveModel);
			this._requestModel = { catalog: effectiveModel, selection: this.model };
			const { preparation, branchEntries } = this._prepareCompaction(settings, effectiveModel);
			if (!preparation) {
				return false;
			}

			abortController = new AbortController();
			this._autoCompactionAbortController = abortController;
			started = true;
			lifecycle?.emit({ kind: "suspend", reason: "compaction" });
			this._emit({ type: "compaction_start", reason });
			abortController.signal.throwIfAborted();

			let extensionCompaction: ExtensionCompactionResult | undefined;

			if (branchEntries) {
				const extensionResult = (await this._extensionRunner.emit({
					type: "session_before_compact",
					preparation,
					branchEntries,
					customInstructions: undefined,
					reason,
					willRetry,
					signal: abortController.signal,
				})) as SessionBeforeCompactResult | undefined;

				if (extensionResult?.cancel) {
					cancelledByExtension = true;
					throw new Error("Compaction cancelled");
				}

				if (extensionResult?.compaction) {
					extensionCompaction = extensionResult.compaction;
					fromExtension = true;
				}
			}
			abortController.signal.throwIfAborted();

			let summary: string;
			let firstKeptEntryId: string;
			let tokensBefore: number;
			let usage: Usage | undefined;
			let details: unknown;

			if (extensionCompaction) {
				// Extension provided compaction content
				summary = extensionCompaction.summary;
				firstKeptEntryId = extensionCompaction.firstKeptEntryId;
				tokensBefore = extensionCompaction.tokensBefore;
				usage = extensionCompaction.usage;
				details = extensionCompaction.details;
			} else {
				// Shared default summary generator, also used by manual compaction.
				const compactResult = await this._runDefaultCompaction(
					preparation,
					model,
					undefined,
					abortController.signal,
					reason,
				);
				summary = compactResult.summary;
				firstKeptEntryId = compactResult.firstKeptEntryId;
				tokensBefore = compactResult.tokensBefore;
				usage = compactResult.usage;
				details = compactResult.details;
			}
			abortController.signal.throwIfAborted();

			if (extensionCompaction) {
				const projection = projectionForAccounting(this.sessionManager);
				const pending = pendingMediaTurn(projection, effectiveModel, this._hiddenDeclarations);
				if (
					pending &&
					!projection.entries
						.slice(0, pending.start + 1)
						.some(({ sourceEntry }) => sourceEntry.id === firstKeptEntryId)
				) {
					throw new Error("Compaction would discard pending media before the model received it.");
				}
			}
			const providerSummary = extensionCompaction?.providerSummary
				? await this._requestProviderSummary(extensionCompaction.providerSummary, firstKeptEntryId, reason)
				: undefined;
			abortController.signal.throwIfAborted();
			// The block request is part of what the compaction cost, in the entry and in the result.
			usage = withProviderSummaryUsage(usage, providerSummary);
			const pruned = this._findIdleSearchLoadedTools(firstKeptEntryId);
			const compactionId = this.sessionManager.appendCompaction(
				summary,
				firstKeptEntryId,
				tokensBefore,
				details,
				fromExtension,
				usage,
				providerSummary,
				pruned,
			);
			this._refreshFinalizedContext();
			this._deactivatePrunedTools(pruned);
			const estimatedTokensAfter = estimateMessagesTokens(
				projectionForAccounting(this.sessionManager).messages,
				this._hiddenDeclarations,
				effectiveModel,
			);

			await this._emitSessionCompact(compactionId, fromExtension, reason, willRetry);

			const result: CompactionResult = {
				summary,
				firstKeptEntryId,
				tokensBefore,
				estimatedTokensAfter,
				usage,
				details,
			};
			this._emit({ type: "compaction_end", reason, result, aborted: false, willRetry });

			if (willRetry) return true;

			// Auto-compaction can complete while follow-up/steering/custom messages are waiting.
			// Continue once so queued messages are delivered.
			return this.agent.hasQueuedMessages();
		} catch (error) {
			const message = error instanceof Error ? error.message : "compaction failed";
			const aborted = abortController?.signal.aborted === true || cancelledByExtension;
			if (started) {
				const errorMessage = aborted
					? undefined
					: reason === "overflow"
						? `Context overflow recovery failed: ${message}`
						: `Auto-compaction failed: ${message}`;
				this._emit({
					type: "compaction_end",
					reason,
					result: undefined,
					aborted,
					willRetry: false,
					errorMessage,
				});
				await this._emitSessionCompactFailed({
					reason,
					errorMessage,
					aborted,
					willRetry: false,
					fromExtension,
				});
			}
			return false;
		} finally {
			this._requestModel = previousRequest;
			if (this._autoCompactionAbortController === abortController) {
				this._autoCompactionAbortController = undefined;
			}
			if (started) lifecycle?.emit({ kind: "resume", reason: "compaction" });
			this._resolveIdleWaitIfIdle();
		}
	}

	/**
	 * Toggle auto-compaction setting.
	 */
	setAutoCompactionEnabled(enabled: boolean): void {
		this.settingsManager.setCompactionEnabled(enabled);
	}

	/** Whether auto-compaction is enabled */
	get autoCompactionEnabled(): boolean {
		return this.settingsManager.getCompactionEnabled();
	}

	async bindExtensions(bindings: ExtensionBindings): Promise<void> {
		if (bindings.uiContext !== undefined) {
			this._extensionUIContext = bindings.uiContext;
		}
		if (bindings.mode !== undefined) {
			this._extensionMode = bindings.mode;
		}
		if (bindings.managedHost !== undefined) {
			this._managedHost = bindings.managedHost;
		}
		if (bindings.commandContextActions !== undefined) {
			this._extensionCommandContextActions = bindings.commandContextActions;
		}
		if (bindings.abortHandler !== undefined) {
			this._extensionAbortHandler = bindings.abortHandler;
		}
		if (bindings.shutdownHandler !== undefined) {
			this._extensionShutdownHandler = bindings.shutdownHandler;
		}
		if (bindings.onError !== undefined) {
			this._extensionErrorListener = bindings.onError;
		}

		const startEvent: SessionStartEvent =
			this._restoredWorkingSession && !this._extensionsBound
				? { ...this._sessionStartEvent, restoredFromWorkingSession: true }
				: this._sessionStartEvent;
		this._extensionsBound = true;
		this._applyExtensionBindings(this._extensionRunner);
		// Replacement owns rebind. A host binding directly at startup needs the same exclusion.
		const startup = this.workingSessionGate.lifecycle.acquire();
		try {
			await this._startExtensions(startEvent);
		} finally {
			startup?.release();
		}
	}

	private async _startExtensions(event: SessionStartEvent): Promise<void> {
		const runner = this._extensionRunner;
		if (runner.uiSignal.aborted) return;
		await this._recordRuntime(event.reason === "reload" ? "reload" : (this._runtimeTrigger ?? event.reason));
		await runner.emit(event);
		if (runner.uiSignal.aborted) return;
		runner.reportUnhandledMcpServers();
		runner.reportUnreachableTools();
		await this.extendResourcesFromExtensions(event.reason === "reload" ? "reload" : "startup");
	}

	/**
	 * Journal what this session start runs with, ahead of the entries its `session_start` handlers append.
	 * A session without a journal gets no record. A new session's record waits in memory with its other
	 * setup entries until the first message creates the file, and a restored working session's until its
	 * first agent run.
	 */
	private async _recordRuntime(trigger: RuntimeRecordData["trigger"]): Promise<void> {
		const persisted = this.sessionManager.isPersisted();
		const managedHost = this._extensionMode === "tui" ? this._managedHost : undefined;
		if (!persisted && !managedHost) return;
		const launcherPid = this._managedHost?.owner.pid;
		const description = describeRuntime(
			{
				trigger,
				process: {
					pid: process.pid,
					mode: this._extensionMode,
					...(launcherPid === undefined ? {} : { launcherPid }),
				},
			},
			this._resourceLoader,
			this._loadedExtensions,
		);
		// Without a journal, provenance is advisory and must not prevent control from starting.
		const data = await (persisted ? description : description.catch(() => undefined));
		if (!data || this.workingSessionGate.lifecycle.exiting) return;
		if (managedHost) captureManagedWorkerRuntime(managedHost, data);
		if (!persisted) return;
		// A restored working session's journal must still equal its saved state if this start is rolled
		// back or tried again: a newer journal is refused. So its startup record waits for the first run.
		if (this._restoredWorkingSession && trigger !== "reload") {
			this._heldRuntimeRecord = data;
			return;
		}
		this._journalHeldRuntimeRecord();
		this.sessionManager.appendCustomEntry(RUNTIME_RECORD_ENTRY, data);
	}

	private _journalHeldRuntimeRecord(): void {
		if (!this._heldRuntimeRecord) return;
		this.sessionManager.appendCustomEntry(RUNTIME_RECORD_ENTRY, this._heldRuntimeRecord);
		this._heldRuntimeRecord = undefined;
	}

	private async extendResourcesFromExtensions(reason: "startup" | "reload"): Promise<void> {
		if (!this._extensionRunner.hasHandlers("resources_discover")) {
			return;
		}

		const { skillPaths, promptPaths, themePaths } = await this._extensionRunner.emitResourcesDiscover(
			this._cwd,
			reason,
		);

		if (this._extensionRunner.uiSignal.aborted) return;
		if (skillPaths.length === 0 && promptPaths.length === 0 && themePaths.length === 0) {
			return;
		}

		const extensionPaths: ResourceExtensionPaths = {
			skillPaths: this.buildExtensionResourcePaths(skillPaths),
			promptPaths: this.buildExtensionResourcePaths(promptPaths),
			themePaths: this.buildExtensionResourcePaths(themePaths),
		};

		this._resourceLoader.extendResources(extensionPaths);
		this._rebuildSystemPrompt(this.getActiveToolNames());
	}

	private buildExtensionResourcePaths(entries: Array<{ path: string; extensionPath: string }>): Array<{
		path: string;
		metadata: { source: string; scope: "temporary"; origin: "top-level"; baseDir?: string };
	}> {
		return entries.map((entry) => {
			const source = this.getExtensionSourceLabel(entry.extensionPath);
			const baseDir = isSyntheticPath(entry.extensionPath) ? undefined : dirname(entry.extensionPath);
			return {
				path: entry.path,
				metadata: {
					source,
					scope: "temporary",
					origin: "top-level",
					baseDir,
				},
			};
		});
	}

	private getExtensionSourceLabel(extensionPath: string): string {
		if (isSyntheticPath(extensionPath)) {
			return `extension:${extensionPath.replace(/[<>]/g, "")}`;
		}
		const base = basename(extensionPath);
		const name = base.replace(/\.(ts|js)$/, "");
		return `extension:${name}`;
	}

	private _tryShutdownIfIdle = (): boolean => {
		if (
			!this._extensionShutdownHandler ||
			this._disposed ||
			!this.isIdle ||
			this.isSettling ||
			!this.workingSessionGate.tryBeginShutdown()
		) {
			return false;
		}
		this._extensionShutdownHandler();
		return true;
	};

	private _applyExtensionBindings(runner: ExtensionRunner): void {
		const lifecycle = this.workingSessionGate.lifecycle;
		if (lifecycle.exiting) runner.cancelPendingUI();
		runner.setUIContext(
			this._extensionUIContext,
			this._extensionMode,
			this._extensionMode === "tui" && lifecycle.isCurrent ? this._tryShutdownIfIdle : undefined,
		);
		runner.setManagedHost(this._managedHost);
		runner.bindCommandContext(this._extensionCommandContextActions);

		this._extensionErrorUnsubscriber?.();
		this._extensionErrorUnsubscriber = this._extensionErrorListener
			? runner.onError(this._extensionErrorListener)
			: undefined;
		// Quit can now clean up this runner, even if a startup hook needs quit to finish.
		if (!this._disposed) lifecycle.finishChange(runner);
	}

	private _refreshCurrentModelFromRegistry(): void {
		const currentModel = this.model;
		if (!currentModel) {
			return;
		}

		const refreshedModel = this._modelRuntime.getModel(currentModel.provider, currentModel.id);
		if (!refreshedModel || refreshedModel === currentModel) {
			return;
		}

		this._selectModel(refreshedModel);
		if (this.persistentRequested && !this.persistent) this.setPersistent(false);
		else if (!this.persistent && this._requiresHostedMode(refreshedModel)) this.setPersistent(true);
		this.setThinkingLevel(this.thinkingLevel);
		this._syncPersistentClock();
	}

	private _bindExtensionCore(runner: ExtensionRunner): void {
		const getCommands = (): SlashCommandInfo[] => {
			const extensionCommands: SlashCommandInfo[] = runner.getRegisteredCommands().map((command) => ({
				name: command.invocationName,
				description: command.description,
				source: "extension",
				sourceInfo: command.sourceInfo,
			}));

			const templates: SlashCommandInfo[] = this.promptTemplates.map((template) => ({
				name: template.name,
				description: template.description,
				source: "prompt",
				sourceInfo: template.sourceInfo,
			}));

			const skills: SlashCommandInfo[] = this._resourceLoader.getSkills().skills.map((skill) => ({
				name: `skill:${skill.name}`,
				description: skill.description,
				source: "skill",
				sourceInfo: skill.sourceInfo,
			}));

			return [...extensionCommands, ...templates, ...skills];
		};

		runner.bindCore(
			{
				sendMessage: (message, options) => {
					this.sendCustomMessage(message, options).catch((err) => {
						runner.emitError({
							extensionPath: "<runtime>",
							event: "send_message",
							error: err instanceof Error ? err.message : String(err),
						});
					});
				},
				sendUserMessage: (content, options) => {
					this._sendUserMessage(content, options).catch((err) => {
						runner.emitError({
							extensionPath: "<runtime>",
							event: "send_user_message",
							error: err instanceof Error ? err.message : String(err),
						});
					});
				},
				appendEntry: (customType, data) => {
					const entryId = this.sessionManager.appendCustomEntry(customType, data);
					const entry = this.sessionManager.getEntry(entryId);
					if (entry) {
						this._emit({ type: "entry_appended", entry });
					}
				},
				appendUsage: ({ kind, provider, model, usage, note }) => {
					const entry = this.sessionManager.appendUsage(kind, provider, model, usage, note);
					this._emit({ type: "entry_appended", entry });
				},
				setSessionName: (name) => {
					this.setSessionName(name);
				},
				getSessionName: () => {
					return this.sessionManager.getSessionName();
				},
				setLabel: (entryId, label) => {
					this.sessionManager.appendLabelChange(entryId, label);
				},
				getActiveTools: () => this.getActiveToolNames(),
				getAllTools: () => this.getAllTools(),
				getModelToolDeclarations: () => {
					const hidden = this._hiddenDeclarations;
					return this.agent.state.tools.filter((tool) => !hidden.has(tool.name)).map(toToolDeclaration);
				},
				getToolRegistryVersion: () => this.toolRegistryVersion,
				getSettings: () => this.settingsManager.getSettings(),
				setActiveTools: (toolNames) => this._setActiveToolsFromExtension(toolNames),
				refreshTools: (registeredToolName?: string) =>
					this._refreshToolRegistry(registeredToolName ? { registeredToolName } : undefined),
				getCommands,
				setModel: async (model) => {
					if (!this._modelRuntime.hasConfiguredAuth(model.provider)) return false;
					await this.setModel(model);
					return true;
				},
				getThinkingLevel: () => this.thinkingLevel,
				setThinkingLevel: (level) => this.setThinkingLevel(level),
			},
			{
				persistentSession: this,
				getModel: () => this.model,
				getScopedModels: () => this._scopedModels,
				getPendingTools: () => this._pendingTools(),
				getPendingMcpTools: () => this._pendingSavedMcpTools(),
				isIdle: () => this.isIdle,
				isProjectTrusted: () => this.settingsManager.isProjectTrusted(),
				getSignal: () => this.agent.signal ?? this._agentRunAbortController?.signal,
				abort: () => {
					if (this._extensionAbortHandler) {
						this._extensionAbortHandler();
						return;
					}
					void this.abort();
				},
				hasPendingMessages: () => this.hasPendingMessages,
				getBackgroundWork: () => this.getBackgroundWork(),
				shutdown: () => {
					this._extensionShutdownHandler?.();
				},
				getContextModel: () => this._limitsModel(),
				getContextUsage: () => this.getContextUsage(),
				compact: (options) => {
					void (async () => {
						try {
							const result = await this.compact(options?.customInstructions);
							options?.onComplete?.(result);
						} catch (error) {
							const err = error instanceof Error ? error : new Error(String(error));
							options?.onError?.(err);
						}
					})();
				},
				getSystemPrompt: () => this.systemPrompt,
				getExecutionCwd: () => this.executionCwd,
				getSystemPromptOptions: () => this._currentBaseSystemPromptOptions(),
				getEffectiveSystemPromptOptions: () => this.getEffectiveSystemPromptOptions(),
				getContextFilesForDirectory: (directory, prompt) =>
					contextFilesForDirectory(
						directory,
						prompt ?? this._runSystemPromptOptions ?? this._baseSystemPromptOptions,
						this.messages,
					),
				executeTool: (callerId, name, args, options) => this._executeNestedToolCall(callerId, name, args, options),
				getCallableTools: () => this._getCallableTools(),
				runInBackground: (callerId, customType, work) => this._startBackgroundToolRun(callerId, customType, work),
			},
			{
				registerProvider: (name, config) => {
					this._modelRuntime.registerProvider(name, config);
					this._refreshCurrentModelFromRegistry();
				},
				registerNativeProvider: (provider) => {
					this._modelRuntime.registerNativeProvider(provider);
					this._refreshCurrentModelFromRegistry();
				},
				unregisterProvider: (name) => {
					this._modelRuntime.unregisterProvider(name);
					this._refreshCurrentModelFromRegistry();
				},
				registerVirtualModel: (definition) => {
					this._modelRuntime.registerVirtualModel(definition);
					this._refreshCurrentModelFromRegistry();
				},
				unregisterVirtualModel: (provider, id) => {
					this._modelRuntime.unregisterVirtualModel(provider, id);
					this._refreshCurrentModelFromRegistry();
				},
			},
		);
	}

	/** Upsert one allowed tool entry into `_toolDefinitions`, prompt metadata, and `_toolRegistry`. */
	private _applyRegisteredTool(entry: RegisteredTool): AgentTool {
		const { definition, sourceInfo } = entry;
		const { name } = definition;
		this._toolDefinitions.set(name, { definition, sourceInfo });
		if (isMcpToolName(name) && !isMcpInputSchemaDeclarable(definition.parameters)) {
			this._nonDeclarableMcpTools.add(name);
		} else {
			this._nonDeclarableMcpTools.delete(name);
		}
		if (!this._supportsModelCaller(name)) {
			this._modelExcludedDeclarations.add(name);
		} else {
			this._modelExcludedDeclarations.delete(name);
		}
		const snippet = this._normalizePromptSnippet(definition.promptSnippet);
		if (snippet) this._toolPromptSnippets.set(name, snippet);
		else this._toolPromptSnippets.delete(name);
		const guidelines = this._normalizePromptGuidelines(definition.promptGuidelines);
		if (guidelines.length > 0) this._toolPromptGuidelines.set(name, guidelines);
		else this._toolPromptGuidelines.delete(name);
		const wrapped = wrapRegisteredTool(entry, this._extensionRunner);
		this._toolRegistry.set(name, wrapped);
		return wrapped;
	}

	/** Rebuild `_toolDefinitions`, prompt metadata, and `_toolRegistry` from current registrations and filters. */
	private _syncToolRegistry(): AgentTool[] {
		this.toolRegistryVersion++;
		this._toolDefinitions = new Map();
		this._nonDeclarableMcpTools = new Set();
		this._modelExcludedDeclarations = new Set();
		this._toolPromptSnippets = new Map();
		this._toolPromptGuidelines = new Map();
		this._toolRegistry = new Map();

		for (const [name, definition] of this._baseToolDefinitions) {
			if (!this._isAllowedTool(name)) continue;
			this._applyRegisteredTool({
				definition,
				sourceInfo: createSyntheticSourceInfo(`${BUILTIN_PATH_PREFIX}${name}`, { source: "builtin" }),
			});
		}

		const wrappedExtensionTools: AgentTool[] = [];
		for (const entry of this._extensionRunner.getAllRegisteredTools()) {
			if (!this._isAllowedTool(entry.definition.name)) continue;
			wrappedExtensionTools.push(this._applyRegisteredTool(entry));
		}
		for (const definition of this._customTools) {
			if (!this._isAllowedTool(definition.name)) continue;
			wrappedExtensionTools.push(
				this._applyRegisteredTool({
					definition,
					sourceInfo: createSyntheticSourceInfo(`<sdk:${definition.name}>`, { source: "sdk" }),
				}),
			);
		}
		const clock = this._registerPersistentClock();
		if (clock) wrappedExtensionTools.push(clock);
		return wrappedExtensionTools;
	}

	/** Incrementally update a single registered tool in O(1) when an extension calls `pi.registerTool()`. */
	private _syncSingleTool(name: string): boolean {
		if (!this._isAllowedTool(name)) return false;

		let entry: RegisteredTool | undefined;
		// Match `_syncToolRegistry()` precedence: sdk customTools > extension tools > base built-ins.
		for (let i = this._customTools.length - 1; i >= 0; i--) {
			const definition = this._customTools[i]!;
			if (definition.name === name) {
				entry = {
					definition,
					sourceInfo: createSyntheticSourceInfo(`<sdk:${definition.name}>`, { source: "sdk" }),
				};
				break;
			}
		}
		if (!entry) entry = this._extensionRunner.getRegisteredTool(name);
		if (!entry) {
			const baseDefinition = this._baseToolDefinitions.get(name);
			if (baseDefinition) {
				entry = {
					definition: baseDefinition,
					sourceInfo: createSyntheticSourceInfo(`${BUILTIN_PATH_PREFIX}${name}`, { source: "builtin" }),
				};
			}
		}
		if (!entry) return false;

		this._applyRegisteredTool(entry);
		this.toolRegistryVersion++;
		return true;
	}

	private _refreshToolRegistry(options?: { activeToolNames?: string[]; registeredToolName?: string }): void {
		if (options?.registeredToolName) {
			const name = options.registeredToolName;
			const wasActivatedOnRegistration = this._toolRegistry.has(name) && this._matchesRegistrationPolicy(name);
			const wasActive = this.agent.state.tools.some((tool) => tool.name === name);
			if (!this._syncSingleTool(name)) {
				return;
			}
			const shouldActivate =
				this._pendingToolNames.has(name) ||
				(!wasActivatedOnRegistration &&
					!this._restoredDeactivatedToolNames.has(name) &&
					this._matchesRegistrationPolicy(name));
			if (!wasActive && !shouldActivate) {
				// Active tool list is unchanged (e.g., batch codemode/deferred MCP tool registrations).
				// Coalesce `prepareLoadout` + system prompt rebuild into a single microtask flush.
				this._scheduleDirtyToolLoadoutFlush();
				return;
			}
			const nextActiveToolNames = this.getActiveToolNames().filter((toolName) => this._isAllowedTool(toolName));
			if (shouldActivate && !nextActiveToolNames.includes(name)) {
				nextActiveToolNames.push(name);
			}
			nextActiveToolNames.push(...this._pendingToolNames);
			this._setActiveTools([...new Set(nextActiveToolNames)]);
			return;
		}

		// Tools that were already activated on registration. A tool whose exposure changes to
		// `direct` or `model-only` (for example from `hidden`) is activated like a new tool.
		const previousActivatedOnRegistration = new Set(
			[...this._toolRegistry.keys()].filter((name) => this._matchesRegistrationPolicy(name)),
		);
		const previousActiveToolNames = this.getActiveToolNames();
		const wrappedExtensionTools = this._syncToolRegistry();

		const nextActiveToolNames = (options?.activeToolNames ?? previousActiveToolNames).filter((name) =>
			this._isAllowedTool(name),
		);
		// Without an allowlist the supplied selection already accounts for built-ins.
		const candidates =
			options?.activeToolNames && !this._allowedTools ? wrappedExtensionTools : this._toolRegistry.values();
		for (const { name } of candidates) {
			if (
				!previousActivatedOnRegistration.has(name) &&
				!this._restoredDeactivatedToolNames.has(name) &&
				this._matchesRegistrationPolicy(name)
			) {
				nextActiveToolNames.push(name);
			}
		}
		// Retry pending tools against the refreshed registrations and exposure.
		nextActiveToolNames.push(...this._pendingToolNames);

		this._setActiveTools([...new Set(nextActiveToolNames)]);
	}

	/** Whether activating the tool declares it to the model. */
	private _isDeclarable(name: string): boolean {
		if (!this._supportsModelCaller(name)) return false;
		const exposure = this._getToolExposure(name);
		return exposure === "direct" || exposure === "model-only";
	}

	/** Explicit matches include normally inactive tools, but not unmatched MCP tools kept for scripts. */
	private _matchesRegistrationPolicy(name: string): boolean {
		return this._allowedTools
			? this._allowedTools(name) && this._isDeclarable(name)
			: this._isActivatedOnRegistration(name);
	}

	/**
	 * Whether registering the tool activates it, which declares it to the model. A `-name` entry of
	 * the `defaultTools` setting or of `--tools`, which apply in that order, keeps the tool inactive.
	 */
	private _isActivatedOnRegistration(name: string): boolean {
		if (!this._isDeclarable(name) || this._toolDefinitions.get(name)?.definition.defaultActive === false)
			return false;
		return this._enabledByToolModifiers(name);
	}

	private _toolModifiers(): readonly string[] {
		// Options that override the setting, such as `--no-builtin-tools`, override its entries too.
		return this._usesDefaultTools
			? [...this.settingsManager.getDefaultToolModifiers(), ...this._defaultToolModifiers]
			: this._defaultToolModifiers;
	}

	private _enabledByToolModifiers(name: string): boolean {
		// The tool joins the default selection, and the entries apply to it in order.
		return applyToolModifiers([name], this._toolModifiers()).includes(name);
	}

	/** Configured default tool names under `usesDefaultTools`, with `defaultToolModifiers` applied. */
	private _getDefaultToolNames(): string[] {
		if (!this._usesDefaultTools) return [];
		const base =
			this.settingsManager.getDefaultTools() ??
			(this._baseToolsOverride ? Object.keys(this._baseToolsOverride) : DEFAULT_TOOL_NAMES);
		return applyToolModifiers(base, this._defaultToolModifiers);
	}

	/**
	 * Tools declared by default in the current runtime under `usesDefaultTools`: configured
	 * `defaultTools` (with `defaultToolModifiers`) plus non-base tools activated on registration.
	 */
	private _getDefaultDeclaredToolNames(): string[] {
		if (!this._usesDefaultTools || this._allowedTools) return [];
		const configured = this._getDefaultToolNames();
		const candidates = [...configured];
		for (const name of this._toolRegistry.keys()) {
			if (!this._baseToolDefinitions.has(name) && this._isActivatedOnRegistration(name)) {
				candidates.push(name);
			}
		}
		return [...new Set(candidates)].filter(
			(name) =>
				this._toolRegistry.has(name) &&
				this._isAllowedTool(name) &&
				this._getToolExposure(name) !== "hidden" &&
				this._isActivatable(name),
		);
	}

	private _buildRuntime(options: { activeToolNames?: string[]; flagValues?: Map<string, boolean | string> }): void {
		const autoResizeImages = this.settingsManager.getImageAutoResize();
		const shellCommandPrefix = this.settingsManager.getShellCommandPrefix();
		const shellPath = this.settingsManager.getShellPath();
		const extensionsResult = this._resourceLoader.getExtensions();
		const baseToolDefinitions = this._baseToolsOverride
			? Object.fromEntries(
					Object.entries(this._baseToolsOverride).map(([name, tool]) => [
						name,
						createToolDefinitionFromAgentTool(tool),
					]),
				)
			: createAllToolDefinitions(this._cwd, {
					read: { autoResizeImages },
					bash: { commandPrefix: shellCommandPrefix, shellPath },
				});

		this._baseToolDefinitions = new Map(
			Object.entries(baseToolDefinitions).map(([name, tool]) => {
				let definition = tool as ToolDefinition;
				if (!this._baseToolsOverride) {
					for (const ext of extensionsResult.extensions) {
						if (ext.wrapBaseToolDefinition) {
							definition = ext.wrapBaseToolDefinition(definition);
						}
					}
				}
				return [name, definition] as const;
			}),
		);

		extensionsResult.runtime.beforeMutation = this.workingSessionGate.beforeMutation;
		extensionsResult.runtime.runWorkingSessionActivity = (action, lifetime) =>
			this.workingSessionGate.run(action, lifetime);
		if (options.flagValues) {
			const types = registeredFlagTypes(extensionsResult.extensions);
			for (const [name, value] of compatibleFlagValues(options.flagValues, types)) {
				extensionsResult.runtime.flagValues.set(name, value);
			}
		}

		this._extensionRunner = new ExtensionRunner(
			extensionsResult.extensions,
			extensionsResult.runtime,
			this._cwd,
			this.sessionManager,
			this._modelRegistry,
			this._agentDir,
		);
		this._loadedExtensions = extensionsResult.extensions;
		if (this._extensionRunnerRef) {
			this._extensionRunnerRef.current = this._extensionRunner;
		}
		this._bindExtensionCore(this._extensionRunner);
		this._applyExtensionBindings(this._extensionRunner);

		const defaultActiveToolNames = this._baseToolsOverride
			? Object.keys(this._baseToolsOverride)
			: ["read", "bash", "edit", "write"];
		const baseActiveToolNames = options.activeToolNames ?? defaultActiveToolNames;
		this._refreshToolRegistry({ activeToolNames: baseActiveToolNames });
	}

	async reload(options?: ReloadOptions, owner?: symbol): Promise<void> {
		const gate = this.workingSessionGate;
		if (this._disposed) throw new Error("Cannot reload a disposed session");
		return gate.runTransition(
			async () => {
				// The outgoing runner owns the barrier even after the incoming runner is installed.
				this._reloadingRunner = this._extensionRunner;
				try {
					await this._reloadingRunner.beginUIReload(() => this._reload(options));
				} finally {
					this._reloadingRunner = undefined;
				}
			},
			() => {
				if (gate.lifecycle.exiting) throw new Error("Native runtime is exiting; cannot reload extensions");
				throw new Error("Another session transition is in progress; cannot reload extensions");
			},
			owner,
		);
	}

	private _checkReloadAdmission(): void {
		this.workingSessionGate.lifecycle.exitSignal.throwIfAborted();
		if (this.isStreaming) {
			throw new Error("Wait for the current response to finish before reloading.");
		}
		if (this.isCompacting) {
			throw new Error("Wait for compaction to finish before reloading.");
		}
	}

	private async _reload(options?: ReloadOptions): Promise<void> {
		this._checkReloadAdmission();
		const { exitSignal } = this.workingSessionGate.lifecycle;
		const onSettingsWriteError = options?.onSettingsWriteError;
		const reportSettingsWrites =
			onSettingsWriteError &&
			(async () => {
				const errors = await raceWithAbortSignal(this.settingsManager.flushWrites(), exitSignal);
				for (const error of errors) onSettingsWriteError(error);
			});
		if (reportSettingsWrites) {
			// Report before reload can discard failed edits in favor of the on-disk values.
			await reportSettingsWrites();
		}
		const oldRunner = this._extensionRunner;
		const previousDefaultTools = new Set(this._getDefaultToolNames());
		// Whether a new session declares the tool unasked. Built-in tools follow `defaultTools`.
		const isDeclaredByDefault = (name: string) =>
			!this._allowedTools && this._baseToolDefinitions.has(name)
				? this._getDefaultToolNames().includes(name) &&
					this._supportsModelCaller(name) &&
					this._getToolExposure(name) !== "hidden"
				: this._matchesRegistrationPolicy(name);
		const previouslyDeclared = new Set([...this._toolRegistry.keys()].filter(isDeclaredByDefault));
		const { result: prepared, publish: publishProviders } = await prepareApiProviderReload(() =>
			DefaultResourceLoader.prepareReload(this._resourceLoader, this.settingsManager),
		);
		try {
			this._checkReloadAdmission();
			options?.beforeRetire?.();
			await this.workingSessionGate.lifecycle.beginChange(oldRunner, async () => {
				// Let cancelled dialogs unwind and paint the reload blocker before invalidating the runner.
				if (this._extensionMode === "tui") await setImmediate();
				await this._cancelBackgroundRuns("Extensions reloaded");
			});
		} catch (error) {
			prepared.discard();
			throw error;
		}
		await emitSessionShutdownEvent(oldRunner, { type: "session_shutdown", reason: "reload" });
		const previousFlagValues = oldRunner.getFlagValues();
		oldRunner.invalidate();
		prepared.publish?.();
		publishProviders();
		this.syncQueueModesFromSettings();
		clearConfigValueCache();
		// Activate tools newly added to defaultTools. Removed ones stay active, and tools disabled
		// during the session stay disabled unless the setting newly adds them.
		const addedDefaultTools = this._getDefaultToolNames().filter((name) => !previousDefaultTools.has(name));
		// Activate tools the reloaded `toolExposure` setting newly declares by default. Left inactive,
		// a tool that tool_search and scripts could reach before would be unreachable.
		const newlyDeclaredByDefault = [...this._toolRegistry.keys()].filter(
			(name) => !previouslyDeclared.has(name) && isDeclaredByDefault(name),
		);
		// Keep the whole selection pending, including newly enabled tools that register in session_start.
		const activeToolNames = [...this.getActiveToolNames(), ...addedDefaultTools, ...newlyDeclaredByDefault].filter(
			(name) => this._isAllowedTool(name),
		);
		this._restoredToolNames = new Set(activeToolNames);
		for (const name of this._restoredToolNames) {
			this._restoredDeactivatedToolNames.delete(name);
			this._pendingToolNames.add(name);
		}
		this._buildRuntime({ activeToolNames, flagValues: previousFlagValues });
		if (reportSettingsWrites && !exitSignal.aborted) {
			// Publication can repair a load failure and queue retained shutdown edits. Check their final outcome
			// after the incoming runner is installed, so quit can still take over while storage is busy.
			await reportSettingsWrites().catch((error: unknown) => {
				if (!exitSignal.aborted || error !== exitSignal.reason) throw error;
			});
			if (exitSignal.aborted) return;
		}
		const target = this.routedModel?.model ?? this.model;
		if (target && usesGoogleApiSelection(target)) await this._refreshGoogleApi(target);
		// Tools registered in session_start are absent during the rebuild. Only those eligible
		// under the old settings could have been deselected. Selected tools are already pending.
		for (const name of previouslyDeclared) {
			if (!this._toolRegistry.has(name) && !this._pendingToolNames.has(name)) {
				this._restoredDeactivatedToolNames.add(name);
			}
		}
		await this._modelRuntime.refresh({ allowNetwork: false });

		if (!this._extensionsBound || this.workingSessionGate.lifecycle.exiting) return;
		await options?.beforeSessionStart?.();
		await this._startExtensions({ type: "session_start", reason: "reload" });
	}

	// =========================================================================
	// Auto-Retry
	// =========================================================================

	/**
	 * Check if an error is retryable (overloaded, rate limit, server errors).
	 * Context overflow errors are NOT retryable (handled by compaction instead).
	 */
	private _isRetryableError(message: AssistantMessage): boolean {
		// Context overflow is handled by compaction, not retry.
		if (isContextOverflow(message, (this._modelForMessage(message) ?? this.model)?.contextWindow ?? 0)) return false;
		return isRetryableAssistantError(message);
	}

	/**
	 * Retry policy + callbacks shared by compaction and branch-summary summarization calls.
	 * Uses the same `settings.retry` budget/backoff as agent-turn retries so a single transient
	 * stream drop no longer fails the whole operation. `source` carries the context
	 * the TUI needs to render the retry and recreate the underlying indicator.
	 */
	private _summarizationRetryCallbacks(
		source: { source: "branchSummary" } | { source: "compaction"; reason: "manual" | "threshold" | "overflow" },
	): RetryCallbacks {
		return {
			onRetryScheduled: (attempt, maxAttempts, delayMs, errorMessage) => {
				this._emit({
					type: "summarization_retry_scheduled",
					attempt,
					maxAttempts,
					delayMs,
					errorMessage,
				});
			},
			onRetryAttemptStart: () => {
				this._emit({
					type: "summarization_retry_attempt_start",
					...source,
				});
			},
			onRetryFinished: () => {
				this._emit({ type: "summarization_retry_finished" });
			},
		};
	}

	private _emitRetryEnded(outcome: RunRetryOutcome, finalError?: string): void {
		const attempt = this._retryAttempt;
		this._retryAttempt = 0;
		this._runLifecycle?.emit({ kind: "recovery", reason: "retry", outcome });
		this._emit({
			type: "auto_retry_end",
			success: outcome === "recovered",
			attempt,
			...(outcome === "recovered" ? {} : { finalError }),
		});
	}

	private _finishCancelledRetry(): void {
		if (this._retryAttempt === 0) return;
		this._emitRetryEnded("cancelled", "Retry cancelled");
	}

	/**
	 * Prepare a retryable error for continuation with exponential backoff.
	 * @returns true if the caller should continue the agent, false otherwise
	 */
	private async _prepareRetry(message: AssistantMessage): Promise<boolean> {
		const settings = this.settingsManager.getRetrySettings();
		if (!settings.enabled || this._retryAttempt >= settings.maxRetries) return false;

		this._retryAttempt++;
		const delayMs = retryDelayMs(settings, this._retryAttempt, message.recoveryDurationMs);
		const controller = new AbortController();
		this._retryAbortController = controller;
		const lifecycle = this._runLifecycle;
		lifecycle?.suspendRetry();
		try {
			this._emit({
				type: "auto_retry_start",
				attempt: this._retryAttempt,
				maxAttempts: settings.maxRetries,
				delayMs,
				errorMessage: message.errorMessage || "Unknown error",
			});
			this._omitRecoveryAttempt(message);
			await sleep(delayMs, undefined, { signal: controller.signal }).catch((error) => {
				if (!controller.signal.aborted) throw error;
			});
		} finally {
			this._retryAbortController = undefined;
			lifecycle?.emit({ kind: "resume", reason: "retry" });
		}
		if (controller.signal.aborted) this._finishCancelledRetry();
		this._resolveIdleWaitIfIdle();
		return !controller.signal.aborted;
	}

	/**
	 * Cancel in-progress retry.
	 */
	abortRetry(): void {
		this._retryAbortController?.abort();
	}

	/** Whether auto-retry is currently in progress */
	get isRetrying(): boolean {
		return this._retryAbortController !== undefined;
	}

	/** Whether auto-retry is enabled */
	get autoRetryEnabled(): boolean {
		return this.settingsManager.getRetryEnabled();
	}

	/**
	 * Toggle auto-retry setting.
	 */
	setAutoRetryEnabled(enabled: boolean): void {
		this.settingsManager.setRetryEnabled(enabled);
	}

	// =========================================================================
	// Bash Execution
	// =========================================================================

	/**
	 * Execute a bash command.
	 * Adds result to agent context and session.
	 * @param command The bash command to execute
	 * @param onChunk Optional streaming callback for output
	 * @param options.excludeFromContext If true, command output won't be sent to LLM (!! prefix)
	 * @param options.id Optional identifier included in bash execution update events
	 * @param options.operations Custom BashOperations for remote execution
	 */
	async executeBash(
		command: string,
		onChunk?: (chunk: string) => void,
		options?: { excludeFromContext?: boolean; id?: string; operations?: BashOperations },
	): Promise<BashResult> {
		const controller = new AbortController();
		const settled = Promise.withResolvers<void>();
		try {
			return await this.workingSessionGate.run(() => {
				this._bashRuns.set(controller, settled.promise);
				return this._executeBash(command, controller.signal, onChunk, options);
			});
		} finally {
			this._bashRuns.delete(controller);
			settled.resolve();
			void this._grantWorkingSession("settled");
		}
	}

	private async _executeBash(
		command: string,
		signal: AbortSignal,
		onChunk?: (chunk: string) => void,
		options?: { excludeFromContext?: boolean; id?: string; operations?: BashOperations },
	): Promise<BashResult> {
		// Apply command prefix if configured (e.g., "shopt -s expand_aliases" for alias support)
		const prefix = this.settingsManager.getShellCommandPrefix();
		const shellPath = this.settingsManager.getShellPath();
		const resolvedCommand = prefix ? `${prefix}\n${command}` : command;

		// Custom BashOperations (such as an earlier `user_bash` remote/sandbox handler) own their
		// directory semantics; default local execution follows the active session directory.
		const activeCwd = options?.operations
			? this._cwd
			: resolveActiveSessionCwd(this.sessionManager, this._cwd, this._resourceLoader.getEventBus?.());
		const result = await executeBashWithOperations(
			resolvedCommand,
			activeCwd,
			options?.operations ?? createLocalBashOperations({ shellPath }),
			{
				onChunk: (delta) => {
					onChunk?.(delta);
					this._emit({ type: "bash_execution_update", id: options?.id, delta });
				},
				signal,
			},
		);

		this.recordBashResult(command, result, options);
		return result;
	}

	/**
	 * Record a bash execution result in session history.
	 * Used by executeBash and by extensions that handle bash execution themselves.
	 */
	recordBashResult(command: string, result: BashResult, options?: { excludeFromContext?: boolean }): void {
		this.workingSessionGate.beforeMutation();
		const bashMessage: BashExecutionMessage = {
			role: "bashExecution",
			command,
			output: result.output,
			exitCode: result.exitCode,
			cancelled: result.cancelled,
			truncated: result.truncated,
			fullOutputPath: result.fullOutputPath,
			...(result.fullOutputError === undefined ? {} : { fullOutputError: result.fullOutputError }),
			timestamp: Date.now(),
			excludeFromContext: options?.excludeFromContext,
		};

		// If agent is streaming, defer adding to avoid breaking tool_use/tool_result ordering
		if (this.isStreaming) {
			// Queue for later - will be flushed on agent_end
			this._pendingBashMessages.push(bashMessage);
		} else {
			this.sessionManager.appendMessage(bashMessage);
			this._refreshFinalizedContext();
		}
	}

	/**
	 * Cancel running bash command.
	 */
	abortBash(): void {
		for (const abortController of [...this._bashRuns.keys()]) {
			abortController.abort();
		}
	}

	/** Whether a bash command is currently running */
	get isBashRunning(): boolean {
		return this._bashRuns.size > 0;
	}

	/** Whether there are pending bash messages waiting to be flushed */
	get hasPendingBashMessages(): boolean {
		return this._pendingBashMessages.length > 0;
	}

	/**
	 * Flush pending bash messages to agent state and session.
	 * Called after agent turn completes to maintain proper message ordering.
	 */
	private _flushPendingBashMessages(): void {
		if (this._pendingBashMessages.length === 0) return;

		for (const bashMessage of this._pendingBashMessages) {
			this.sessionManager.appendMessage(bashMessage);
		}
		this._pendingBashMessages = [];
		this._refreshFinalizedContext();
	}

	// =========================================================================
	// Session Management
	// =========================================================================

	/**
	 * Set a display name for the current session.
	 */
	setSessionName(name: string): void {
		this.sessionManager.appendSessionInfo(name);
		const event = { type: "session_info_changed", name: this.sessionManager.getSessionName() } as const;
		this._emit(event);
		void this._extensionRunner.emit(event);
	}

	// =========================================================================
	// Tree Navigation
	// =========================================================================

	/**
	 * Navigate to a different node in the session tree.
	 * Unlike fork() which creates a new session file, this stays in the same file.
	 *
	 * @param targetId The entry ID to navigate to
	 * @param options.summarize Whether user wants to summarize abandoned branch
	 * @param options.customInstructions Custom instructions for summarizer
	 * @param options.replaceInstructions If true, customInstructions replaces the default prompt
	 * @param options.label Label to attach to the branch summary entry
	 * @returns Result with editorText (if user message) and cancelled status
	 */
	async navigateTree(
		targetId: string,
		options: { summarize?: boolean; customInstructions?: string; replaceInstructions?: boolean; label?: string } = {},
	): Promise<{ editorText?: string; cancelled: boolean; aborted?: boolean; summaryEntry?: BranchSummaryEntry }> {
		return this.workingSessionGate.run(() => this._navigateTree(targetId, options));
	}

	private async _navigateTree(
		targetId: string,
		options: { summarize?: boolean; customInstructions?: string; replaceInstructions?: boolean; label?: string },
	): Promise<{ editorText?: string; cancelled: boolean; aborted?: boolean; summaryEntry?: BranchSummaryEntry }> {
		if (this.isStreaming || this._promptPreflightCount > 0) {
			throw new Error("Wait for the current response to finish before navigating the session tree.");
		}
		if (this.isCompacting) {
			throw new Error(
				"Wait for the current compaction or tree navigation to finish before navigating the session tree.",
			);
		}

		const oldLeafId = this.sessionManager.getLeafId();
		const targetEntry = this.sessionManager.getEntry(targetId);
		if (!targetEntry) {
			throw new Error(`Entry ${targetId} not found`);
		}
		const { newLeafId, editorText } = resolveTreeNavigationTarget(targetEntry);

		// No-op only when the selected entry is the leaf and stays the leaf. A user or custom message at the
		// leaf moves it to the parent; one whose parent is the leaf still returns its text for the editor.
		if (targetId === oldLeafId && newLeafId === targetId) {
			return { cancelled: false };
		}

		// Model required for summarization
		if (options.summarize && !this.model) {
			throw new Error("No model available for summarization");
		}

		// Collect entries to summarize (from old leaf to the common ancestor with the new leaf). A selected
		// user or custom message leaves the context too, so it is summarized with the rest of the branch.
		const { entries: entriesToSummarize, commonAncestorId } = collectEntriesForBranchSummary(
			this.sessionManager,
			oldLeafId,
			newLeafId,
		);

		// Prepare event data - mutable so extensions can override
		let customInstructions = options.customInstructions;
		let replaceInstructions = options.replaceInstructions;
		let label = options.label;

		const preparation: TreePreparation = {
			targetId,
			oldLeafId,
			commonAncestorId,
			entriesToSummarize,
			userWantsSummary: options.summarize ?? false,
			customInstructions,
			replaceInstructions,
			label,
		};

		// Set up abort controller for summarization
		this.workingSessionGate.admitTurn(this._extensionRunner);
		const abortController = new AbortController();
		this._branchSummaryAbortController = abortController;

		try {
			let extensionSummary: { summary: string; details?: unknown; usage?: Usage } | undefined;
			let fromExtension = false;

			// Emit session_before_tree event
			if (this._extensionRunner.hasHandlers("session_before_tree")) {
				const result = (await this._extensionRunner.emit({
					type: "session_before_tree",
					preparation,
					signal: abortController.signal,
				})) as SessionBeforeTreeResult | undefined;

				if (result?.cancel) {
					return { cancelled: true };
				}

				if (result?.summary && options.summarize) {
					extensionSummary = result.summary;
					fromExtension = true;
				}

				// Allow extensions to override instructions and label
				if (result?.customInstructions !== undefined) {
					customInstructions = result.customInstructions;
				}
				if (result?.replaceInstructions !== undefined) {
					replaceInstructions = result.replaceInstructions;
				}
				if (result?.label !== undefined) {
					label = result.label;
				}
			}

			// Run default summarizer if needed
			let summaryText: string | undefined;
			let summaryDetails: unknown;
			let summaryUsage: Usage | undefined;
			if (options.summarize && entriesToSummarize.length > 0 && !extensionSummary) {
				const signal = abortController.signal;
				const branchSummarySettings = this.settingsManager.getBranchSummarySettings();
				const result = await generateBranchSummary(entriesToSummarize, {
					...(await this._getSummarizationRequestAuth(this.model!, signal)),
					signal,
					customInstructions,
					replaceInstructions,
					reserveTokens: branchSummarySettings.reserveTokens,
					streamFn: this.agent.streamFunction,
					retry: this.settingsManager.getRetrySettings(),
					callbacks: this._summarizationRetryCallbacks({ source: "branchSummary" }),
				});
				if (result.aborted) {
					return { cancelled: true, aborted: true };
				}
				if (result.error) {
					throw new Error(result.error);
				}
				summaryText = result.summary;
				summaryUsage = result.usage;
				summaryDetails = {
					readFiles: result.readFiles || [],
					modifiedFiles: result.modifiedFiles || [],
				};
			} else if (extensionSummary) {
				summaryText = extensionSummary.summary;
				summaryDetails = extensionSummary.details;
				summaryUsage = extensionSummary.usage;
			}

			// The run's captured context and store writes belong to the branch being left. Cancelling only
			// here keeps accepted work alive when navigation is rejected or vetoed.
			await this._cancelBackgroundRuns("Session tree navigated");

			// Switch leaf (with or without summary)
			// Summary is attached at the navigation target position (newLeafId), not the old branch
			let summaryEntry: BranchSummaryEntry | undefined;
			if (summaryText) {
				// Create summary at target position (can be null for root)
				const summaryId = this.sessionManager.branchWithSummary(
					newLeafId,
					summaryText,
					summaryDetails,
					fromExtension,
					summaryUsage,
				);
				summaryEntry = this.sessionManager.getEntry(summaryId) as BranchSummaryEntry;

				// Attach label to the summary entry
				if (label) {
					this.sessionManager.appendLabelChange(summaryId, label);
				}
			} else if (newLeafId === null) {
				// No summary, navigating to root - reset leaf
				this.sessionManager.resetLeaf();
			} else {
				// No summary, navigating to non-root
				this.sessionManager.branch(newLeafId);
			}

			// Attach label to target entry when not summarizing (no summary entry to label)
			if (label && !summaryText) {
				this.sessionManager.appendLabelChange(targetId, label);
			}

			// Update finalized context from the canonical session projection.
			this._refreshFinalizedContext();
			this._restoreToolsFromTranscript(this._defaultToolModifiers);
			this._syncPersistentClock();

			// The selected context is installed; session_tree handlers may now prompt or navigate again.
			this._branchSummaryAbortController = undefined;
			await this._extensionRunner.emit({
				type: "session_tree",
				newLeafId: this.sessionManager.getLeafId(),
				oldLeafId,
				summaryEntry,
				fromExtension: summaryText ? fromExtension : undefined,
			});

			// Emit to custom tools

			return { editorText, cancelled: false, summaryEntry };
		} finally {
			// A navigation started from session_tree owns the controller now; do not clear it.
			if (this._branchSummaryAbortController === abortController) {
				this._branchSummaryAbortController = undefined;
			}
			this._resolveIdleWaitIfIdle();
		}
	}

	/**
	 * Get all user messages from session for fork selector.
	 */
	getUserMessagesForForking(): Array<{ entryId: string; text: string }> {
		const entries = readonlySessionEntries(this.sessionManager);
		const result: Array<{ entryId: string; text: string }> = [];

		for (const entry of entries) {
			if (entry.type !== "message") continue;
			if (entry.message.role !== "user") continue;

			const text = contentText(entry.message.content, "");
			if (text) {
				result.push({ entryId: entry.id, text });
			}
		}

		return result;
	}

	/**
	 * Get session statistics. Aggregates over ALL session entries (including
	 * history that was compacted away), so token/cost totals reflect what was
	 * actually billed across the session.
	 */
	getSessionStats(): SessionStats {
		let userMessages = 0;
		let assistantMessages = 0;
		let toolResults = 0;
		let totalMessages = 0;
		let toolCalls = 0;
		const usageTotals = createUsageTotals();

		for (const entry of readonlySessionEntries(this.sessionManager)) {
			if (entry.type === "usage") {
				addUsageToTotals(usageTotals, entry.usage);
			} else if ((entry.type === "branch_summary" || entry.type === "compaction") && entry.usage) {
				addUsageToTotals(usageTotals, entry.usage);
			}
			if (entry.type !== "message") continue;
			totalMessages++;
			const message = entry.message;
			if (message.role === "user") {
				userMessages++;
			} else if (message.role === "toolResult") {
				toolResults++;
				if (message.usage) {
					addUsageToTotals(usageTotals, message.usage);
				}
			} else if (message.role === "assistant") {
				assistantMessages++;
				const assistantMsg = message as AssistantMessage;
				if (Array.isArray(assistantMsg.content)) {
					toolCalls += assistantMsg.content.filter((c) => c.type === "toolCall").length;
				}
				addUsageToTotals(usageTotals, assistantMsg.usage);
			}
		}

		return {
			sessionFile: this.sessionFile,
			sessionId: this.sessionId,
			userMessages,
			assistantMessages,
			toolCalls,
			toolResults,
			totalMessages,
			tokens: {
				input: usageTotals.input,
				output: usageTotals.output,
				cacheRead: usageTotals.cacheRead,
				cacheWrite: usageTotals.cacheWrite,
				total: usageTotals.input + usageTotals.output + usageTotals.cacheRead + usageTotals.cacheWrite,
			},
			cost: usageTotals.cost,
			contextUsage: this.getContextUsage(),
		};
	}

	getContextUsage(): ContextUsage | undefined {
		const hidden = this._hiddenDeclarations;
		const model = this._limitsModel();
		const contextWindow = model?.contextWindow ?? 0;
		if (!model || contextWindow <= 0) {
			this._contextUsageCache = undefined;
			return undefined;
		}

		const leaf = this.sessionManager.getLeafEntry();
		if (!leaf && this.sessionManager.getLeafId() === null) {
			this._contextUsageCache = undefined;
			return { tokens: 0, contextWindow, percent: 0 };
		}
		const sessionId = this.sessionId;
		const cached = this._contextUsageCache;
		const budget = contextBudgetSnapshot(model);
		// Entries are append-only. Reload/import replaces their objects even when IDs are reused.
		// ponytail: only the last scalar is reused; a new leaf still scans raw ancestry. Optimize
		// projection separately if first-read latency becomes a measured bottleneck.
		if (cached?.sessionId === sessionId && cached.leaf === leaf && isDeepStrictEqual(cached.model, budget)) {
			return { ...cached.value };
		}

		// After compaction, the last assistant usage reflects pre-compaction context size.
		// We can only trust usage from an assistant that responded after the latest compaction.
		// If no such assistant exists, context token count is unknown until the next LLM response.
		const projection = this.sessionManager.buildSessionProjection();
		const branch = this.sessionManager.getBranch({ images: "defer" });
		const latestCompaction = getLatestCompactionEntry(branch);
		let usageIsUnknown = false;

		if (latestCompaction) {
			const projectedAssistants = new Set(
				projection.entries.flatMap((entry) =>
					entry.messages.some(
						(message) => message.role === "assistant" && getAssistantContextUsageTokens(message) > 0,
					)
						? [entry.sourceEntry.id]
						: [],
				),
			);
			const compactionIndex = branch.findIndex((entry) => entry.id === latestCompaction.id);
			const hasPostCompactionUsage = branch
				.slice(compactionIndex + 1)
				.some((entry) => projectedAssistants.has(entry.id));
			usageIsUnknown = !hasPostCompactionUsage;
		}

		const tokens = usageIsUnknown
			? null
			: estimateProjectedContextTokens(this._withPendingToolChanges(projection, model), hidden, model).tokens;
		const value: ContextUsage = {
			tokens,
			contextWindow,
			percent: tokens === null ? null : (tokens / contextWindow) * 100,
		};
		this._contextUsageCache = leaf ? { sessionId, leaf, model: budget, value } : undefined;
		return { ...value };
	}

	/**
	 * Export session to HTML.
	 * @param outputPath Optional output path (defaults to session directory)
	 * @param options Optional export presentation settings
	 * @returns Path to exported file
	 */
	async exportToHtml(
		outputPath?: string,
		options: { themeName?: string; maxSizeBytes?: number } = {},
	): Promise<string> {
		const themeName = [options.themeName, this.settingsManager.getTheme()].find(
			(candidate) => candidate !== undefined && getThemeByName(candidate) !== undefined,
		);
		const activeCwd = resolveActiveSessionCwd(this.sessionManager, this._cwd, this._resourceLoader.getEventBus?.());

		// Unlike a live poll, an export belongs to the original session even if the user switches away.
		const { sessionId, sessionFile } = this;
		const original = captureHtmlSession(this.sessionManager, this.state);
		const runner = this._extensionRunner;
		const collected = await runner.emitSessionUsage();
		const { createToolHtmlRenderer, exportHtmlSnapshot } = await loadHtmlExport();
		const toolRenderer = createToolHtmlRenderer({
			getToolRenderers: (name) => runner.resolveToolRenderers(name, () => this.getToolDefinition(name)),
			theme,
			cwd: activeCwd,
		});

		const snapshot =
			this.sessionId === sessionId && this.sessionFile === sessionFile
				? captureHtmlSession(this.sessionManager, this.state)
				: original;
		return await exportHtmlSnapshot(
			snapshot,
			{
				outputPath,
				cwd: activeCwd,
				themeName,
				toolRenderer,
				maxSizeBytes: options.maxSizeBytes,
			},
			collected,
		);
	}

	/**
	 * Export the current session branch to a JSONL file.
	 * Writes the session header followed by all entries on the current branch path.
	 * @param outputPath Target file path. If omitted, generates a timestamped file in cwd.
	 * @returns The resolved output file path.
	 */
	exportToJsonl(outputPath?: string): string {
		const activeCwd = resolveActiveSessionCwd(this.sessionManager, this._cwd, this._resourceLoader.getEventBus?.());
		return exportSessionToJsonl(this.sessionManager, outputPath, undefined, activeCwd);
	}

	/**
	 * Export the current session to HTML, JSON, or JSONL (with optional `.gz`/`.zst` compression
	 * and opt-in `--max-size`) based on the target path extension.
	 */
	async exportToFile(
		outputPath?: string,
		options: { themeName?: string; maxSizeBytes?: number } = {},
	): Promise<string> {
		const target = parseExportTarget(outputPath);
		if (outputPath && (target.format === "json" || target.format === "jsonl")) {
			const activeCwd = resolveActiveSessionCwd(
				this.sessionManager,
				this._cwd,
				this._resourceLoader.getEventBus?.(),
			);
			return await exportSessionToDataFile(this.sessionManager, outputPath, {
				cwd: activeCwd,
				maxSizeBytes: options.maxSizeBytes,
			});
		}
		return await this.exportToHtml(outputPath, options);
	}

	/**
	 * Ask the current model to describe what went wrong in this session for a bug report.
	 * Used when the user declines to share the transcript itself.
	 */
	async summarizeForBugReport(options: { hint?: string; signal: AbortSignal }): Promise<string> {
		const model = this.model;
		if (!model) {
			throw new Error("No model selected");
		}
		return generateBugReportSummary({
			...(await this._getSummarizationRequestAuth(model, options.signal)),
			messages: this.messages,
			hint: options.hint,
			signal: options.signal,
			streamFn: this.agent.streamFunction,
			retry: this.settingsManager.getRetrySettings(),
			sessionId: this.sessionId,
		});
	}

	// =========================================================================
	// Utilities
	// =========================================================================

	/** Get the last assistant reply for /copy, skipping invisible text and interrupted turns without text. */
	getLastAssistantText(): string | undefined {
		const messages = this.messages;
		for (let i = messages.length - 1; i >= 0; i--) {
			const message = messages[i];
			if (message.role !== "assistant") continue;
			const text = visibleAssistantText(message);
			if (text) return text.trim();
			// A normally completed reply with no text blocks still ends the search (#12119).
			if (message.stopReason === "stop" && !message.content.some((block) => block.type === "text")) return undefined;
		}
		return undefined;
	}

	// =========================================================================
	// Extension System
	// =========================================================================

	createReplacedSessionContext(): ReplacedSessionContext {
		return this._extensionRunner.createReplacedSessionContext({
			sendMessage: (message, options) => this.sendCustomMessage(message, options),
			sendUserMessage: (content, options) => this.sendUserMessage(content, options),
		});
	}

	/**
	 * Check if extensions have handlers for a specific event type.
	 */
	hasExtensionHandlers(eventType: string): boolean {
		return this._extensionRunner.hasHandlers(eventType);
	}

	/**
	 * Get the extension runner (for setting UI context and error handlers).
	 */
	get extensionRunner(): ExtensionRunner {
		return this._extensionRunner;
	}
}
