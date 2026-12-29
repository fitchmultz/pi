/** Compaction accepts "auto" to select the resolved model's native summary scope. */
export const SUPPORTS_AUTO_PROVIDER_SUMMARY = true;

export type { NativeWatchCall, WatchCall, WatchEnd, WatchHandle } from "@earendil-works/chord/watch";
export {
	calculateReplayContextTokens as calculateContextTokens,
	estimateContentTokens,
	estimateMessageTokens,
} from "@earendil-works/pi-ai/utils/estimate";
export { defineDoc, defineDocFamily } from "./documents.ts";
export {
	AssistantEntry,
	CompactionEntry,
	defineEntry,
	type ProviderSummaryBlock,
	ResetEntry,
	SilentTurnEntry,
	SystemEntry,
	ToolResultEntry,
	UserEntry,
} from "./entries.ts";
export {
	ConversationBusy,
	ConversationIdle,
	ReadAfterWrite,
	ReadOnlySession,
	SessionFailed,
	StorageCapacityError,
	StorageRequestError,
} from "./errors.ts";
export {
	AgentDoc,
	configure,
	DEFAULT_COMPACTION_POLICY,
	DEFAULT_PROGRESS_POLICY,
	DEFAULT_RESTART_LIMIT,
	DEFAULT_RETRY_POLICY,
	effectiveToolExposure,
	requiresHostedPersistence,
	resolveCompactionPolicy,
	softReminderBandError,
} from "./harness/agent.ts";
export {
	type CompactionCheckpoint,
	type CompactionInput,
	CompactionTask,
	type SummaryRequest,
} from "./harness/compaction.ts";
export { defineExtension, defineTool, hook, hookTask, section, wrapSection, wrapTool } from "./harness/define.ts";
export {
	type GenerationCheckpoint,
	type GenerationInput,
	type GenerationResult,
	GenerationTask,
} from "./harness/generation.ts";
export { bindMediaProvider, prepareBoundMedia } from "./harness/google-files.ts";
export { DEFAULT_HARNESS_IDENTITY, Harness } from "./harness/harness.ts";
export { InboxDoc, type InboxItem, type InboxState, type WithdrawnInput } from "./harness/inbox.ts";
export {
	type CompactionFailure,
	type CompactionStatus,
	LiveDoc,
	type LiveRun,
	type LiveState,
	type NestedToolSlot,
	type NestedToolSummary,
	type RunFailure,
	type RunFailureReason,
	type ToolSlot,
} from "./harness/live.ts";
export { ProviderDoc, type ProviderState } from "./harness/provider.ts";
export { createRegistry } from "./harness/registry.ts";
export { registryReader } from "./harness/registry-reader.ts";
export { completeWithMedia } from "./harness/request-media-budget.ts";
export type { BlockedReason } from "./harness/scheduler.ts";
export type { TaskGraph, TaskGraphNode, TaskGraphState, TaskGraphWatch } from "./harness/task-graph.ts";
export { DURABLE_TELEMETRY_SCHEMA } from "./harness/telemetry.ts";
export {
	NestedCallDoc,
	type NestedCallState,
	ToolTask,
	type ToolTaskCheckpoint,
	type ToolTaskInput,
	type ToolTaskResult,
} from "./harness/tool.ts";
export {
	ConversationTranscript,
	type ConversationTranscriptOptions,
	type EntryLoader,
	type TranscriptItem,
	type TranscriptView,
} from "./harness/transcript.ts";
export type {
	AfterFailedRun,
	AfterToolsDecision,
	Agent,
	AgentChange,
	AgentState,
	AnyTask,
	CompactionHooks,
	CompactionPolicy,
	CompactionProviderSummary,
	CompactionReason,
	CompactionResult,
	CompactionSettings,
	CompactionSoftReminder,
	CompactionSoftReminderConfig,
	CompactionSoftReminderHook,
	ContextView,
	Conversation,
	ConversationAbortOptions,
	ConversationAbortResult,
	ConversationCreateOptions,
	ConversationHandle,
	ConversationInit,
	ConversationRetryPolicy,
	ConversationStreamOptions,
	ConversationWatch,
	EnvTarget,
	Extension,
	GenerationHooks,
	HarnessInspection,
	HarnessOptions,
	HarnessSettings,
	HookApi,
	HookRegistration,
	HookResult,
	HooksOf,
	HookTask,
	HostedPersistentModel,
	InputEntry,
	InputSubmissionDraft,
	LoadedSearchTool,
	ModelRef,
	NestedCallOptions,
	NestedToolCall,
	NestedToolExecutionResult,
	PersistentReasoningPin,
	PersistentReasoningState,
	ProgressPolicy,
	PromptInput,
	PromptSection,
	ProviderRequestIdentity,
	ProviderSummaryRequest,
	QueueMode,
	ReasoningPersistence,
	Registry,
	RegistryReader,
	RegistrySnapshot,
	RetainedOutput,
	RunCut,
	RunEnd,
	RunEndApi,
	RunSummary,
	Settings,
	SettledSubmissionRecord,
	SettledTask,
	Submission,
	SubmissionDraft,
	TaskInspection,
	ToolControl,
	ToolDiagnostic,
	ToolExecutionApi,
	ToolExecutionMode,
	ToolExecutionResult,
	ToolExposure,
	ToolHookCall,
	ToolHooks,
	ToolNamespace,
	ToolOutcome,
	ToolPark,
	ToolRegistration,
	UserInput,
	Wake,
	Wrap,
	YieldDecision,
} from "./harness/types.ts";
export { recordUsage, UsageDoc, type UsageState } from "./harness/usage.ts";
export type { ConversationView, ConversationWindow } from "./harness/view.ts";
export * from "./media/content.ts";
export * from "./media/contract.ts";
export * from "./media/materialize.ts";
export * from "./media/mime.ts";
export { sha256Hex } from "./media/sha256.ts";
export { CorruptMediaError } from "./media/store.ts";
export { createSession } from "./session/session.ts";
export {
	defineSignal,
	type SignalDefinition,
	type SignalKey,
	type SignalResult,
	type SignalState,
	type SignalToken,
	SubmissionSettled,
} from "./signals.ts";
export { MemoryStorage } from "./storage/memory.ts";
export { defineTask } from "./tasks.ts";
export { STAY_SILENT_TOOL_NAME } from "./tools/stay-silent.ts";
export type {
	CheckpointInfo,
	CommitChange,
	CommitObservation,
	CommitObserver,
	CommitOptions,
	CommitPersistence,
	CommitPublication,
	CommitResult,
	CommonDocDefinition,
	ContextEdit,
	ConversationDocFamilyToken,
	ConversationDocToken,
	ConversationId,
	ConversationOwnership,
	ConversationQuery,
	ConversationRecord,
	Cursor,
	DocDefinition,
	DocFamilyDefinition,
	DocFamilyToken,
	DocToken,
	DocumentAddress,
	DocumentCommitChange,
	DocumentContent,
	DocumentCopySource,
	DocumentCreate,
	DocumentId,
	DocumentObserver,
	DocumentPoint,
	DocumentQuery,
	DocumentReader,
	DocumentRecord,
	DocumentSemantics,
	DocumentWatch,
	Entry,
	EntryAppendOptions,
	EntryDraft,
	EntryId,
	EntryQuery,
	EntryRecord,
	HookRunner,
	HostCallback,
	Id,
	JoinPolicy,
	JsonObject,
	LatestConversationSemantics,
	NextTaskState,
	Observation,
	Observer,
	Page,
	PhaseHandler,
	Report,
	ReportFrom,
	ReportInfo,
	ReportTask,
	RewindableConversationDocFamilyToken,
	RewindableConversationDocToken,
	RewindableConversationSemantics,
	RunningTask,
	ScanOrder,
	Seq,
	Session,
	SessionDocFamilyToken,
	SessionDocToken,
	SessionEnd,
	SetTimer,
	Storage,
	StorageWrite,
	StoredDocument,
	SubmissionCreate,
	SubmissionId,
	SubmissionNotify,
	SubmissionQuery,
	SubmissionRecord,
	SubmissionSettlement,
	TableCommitChange,
	Task,
	TaskDefinition,
	TaskDocFamilyToken,
	TaskDocToken,
	TaskId,
	TaskOptions,
	TaskOutcome,
	TaskOutcomeError,
	TaskOwnership,
	TaskQuery,
	TaskRecord,
	TaskRuntime,
	TaskState,
	Tx,
	TypedEntry,
	TypedEntryDraft,
	WakeReason,
} from "./types.ts";
export { ROOT_CONVERSATION_ID } from "./types.ts";

/** Load the optional discovery extension without pulling it into the base harness entry graph. */
export async function loadToolSearchExtension() {
	return (await toolSearchModule()).createToolSearchExtension();
}

const toolSearchModule = () => import("./tool-search/index.ts");
