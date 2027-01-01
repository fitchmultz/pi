/**
 * Interactive mode for the coding agent.
 * Handles TUI rendering and user interaction, delegating business logic to AgentSession.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentMessage, ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { AuthEvent, AuthPrompt, MediaContent, MessageOrigin } from "@earendil-works/pi-ai";
import {
	type AssistantMessage,
	type ImageContent,
	isRetryableAssistantError,
	type Message,
	type Model,
	type Usage,
} from "@earendil-works/pi-ai/compat";
import { compareProviders } from "@earendil-works/pi-ai/providers/preferred";
import type {
	AutocompleteItem,
	AutocompleteProvider,
	EditorComponent,
	Keybinding,
	KeyId,
	MarkdownTheme,
	OverlayHandle,
	OverlayOptions,
	ProgramResumeCommand,
	ScrollView,
	SlashCommand,
} from "@earendil-works/pi-tui";
import * as TuiLayouts from "@earendil-works/pi-tui";
import {
	CombinedAutocompleteProvider,
	type Component,
	Container,
	type DefaultTextStyle,
	fuzzyFilter,
	getCapabilities,
	hyperlink,
	isKeyRelease,
	Markdown,
	matchesKey,
	onAsyncImageReady,
	onCapabilitiesChange,
	Spacer,
	setCapabilityOverrides,
	setKeybindings,
	type Terminal,
	Text,
	type TUI,
	TuiAltScreen,
	TuiMainScreen,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	visibleWidth,
} from "@earendil-works/pi-tui";
import chalk from "chalk";
import { spawn } from "child_process";
import type { RestartStartupStage } from "../../cli/restart-protocol.ts";
import {
	APP_NAME,
	APP_TITLE,
	CONFIG_DIR_NAME,
	detectInstallChange,
	getAgentDir,
	getAuthPath,
	getDebugLogPath,
	getDocsPath,
	getForkRelease,
	usesDefaultAgentDir,
	VERSION,
} from "../../config.ts";
import {
	type AgentSession,
	type AgentSessionEvent,
	parseSkillBlock,
	type QueuedPrompt,
	resolveTreeNavigationTarget,
} from "../../core/agent-session.ts";
import {
	type AgentSessionRuntime,
	InvalidResumeBranchError,
	SessionImportFileNotFoundError,
} from "../../core/agent-session-runtime.ts";
import type { AgentSessionRuntimeDiagnostic } from "../../core/agent-session-services.ts";
import { type CacheMiss, collectCacheMisses, computeCacheWaste, detectCacheMiss } from "../../core/cache-stats.ts";
import { formatCacheWarmingStatus, formatCacheWarmingUsage } from "../../core/cache-warmer.ts";
import { type CrashRecord, findExtensionStackMatches, recordCrash, takeUnnotifiedCrash } from "../../core/crash-log.ts";
import { DEFAULT_THINKING_LEVEL, THINKING_LEVEL_OPTIONS } from "../../core/defaults.ts";
import type {
	AutocompleteProviderFactory,
	EditorFactory,
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionRunner,
	ExtensionUIContext,
	ExtensionUIDialogOptions,
	ExtensionWidgetOptions,
	MarkdownTransformer,
	ProjectTrustContext,
	ReplacedSessionContext,
	SlashCommandResult,
	UserBashEventResult,
	WorkingIndicatorOptions,
} from "../../core/extensions/index.ts";
import { FooterDataProvider, type ReadonlyFooterDataProvider } from "../../core/footer-data-provider.ts";
import {
	applyHttpProxySettings,
	configureHttpDispatcher,
	formatHttpIdleTimeoutMs,
} from "../../core/http-dispatcher.ts";
import { journalToolCallIds } from "../../core/journal-entries.ts";
import {
	hasDeferredJournalImages,
	markHydratedJournalMediaExposed,
	materializeJournalEntries,
	materializeJournalEntry,
	previewJournalEntryForTranscriptExit,
} from "../../core/journal-images.ts";
import { type AppKeybinding, KeybindingsManager } from "../../core/keybindings.ts";
import { createCompactionSummaryMessage, createCustomMessage } from "../../core/messages.ts";
import {
	defaultModelPerProvider,
	findExactModelReferenceMatch,
	findProviderDefault,
	resolveModelScopeFromModels,
} from "../../core/model-resolver.ts";
import { CredentialSynchronizationError } from "../../core/model-runtime.ts";
import { DefaultPackageManager } from "../../core/package-manager.ts";
import { isMediaContent, isQueuedPrompt, promptAttachments } from "../../core/prompt-attachments.ts";
import { findMatchingProviders } from "../../core/provider-matching.ts";
import { RADIUS_PROVIDER_ID } from "../../core/radius.ts";
import { planRadiusMcpServer } from "../../core/radius-mcp.ts";
import { replyInsertion } from "../../core/reply-block.ts";
import type { ResourceDiagnostic } from "../../core/resource-loader.ts";
import {
	formatMissingSessionCwdPrompt,
	getMissingSessionCwdOptions,
	type MissingSessionCwdChoice,
	MissingSessionCwdError,
	resolveSessionInputPath,
	SessionExecutionCwdError,
} from "../../core/session-cwd.ts";
import { parseExportCommandArgs } from "../../core/session-export.ts";
import {
	activeSessionBranch,
	type CompactionEntry,
	type ContextEditEntry,
	readonlySessionEntries,
	type SessionEntry,
	type SessionInfo,
	SessionManager,
	sessionEntryToContextMessages,
	type UsageEntry,
} from "../../core/session-manager.ts";
import { type SessionUsageSource, sessionUsageReport, sumUsageRows } from "../../core/session-usage.ts";
import {
	formatSettingsWriteError,
	requireSettingsWrites,
	SettingsPersistenceError,
} from "../../core/settings-diagnostics.ts";
import type { CompactView, FullscreenExitOutput, TuiMode } from "../../core/settings-manager.ts";
import { BUILTIN_SLASH_COMMANDS } from "../../core/slash-commands.ts";
import { getSourcePackageKey, type SourceInfo } from "../../core/source-info.ts";
import {
	getAvailableThemes,
	getAvailableThemesWithPaths,
	getThemeByName,
	onThemeChange,
	SYSTEM_THEME_NAME,
	setRegisteredThemes,
	stopThemeWatcher,
	Theme,
	type ThemeColor,
	theme,
} from "../../core/theme/theme.ts";
import { getEditorTheme, getMarkdownTheme } from "../../core/theme/widgets.ts";
import { isHiddenTranscriptTool } from "../../core/tool-presentation.ts";
import {
	canRenderCompletedToolDirectly,
	hasCustomToolRenderer,
	withBuiltInRenderers,
} from "../../core/tools/renderers/index.ts";
import type { TruncationResult } from "../../core/tools/truncate.ts";
import { hasTrustRequiringProjectResources, ProjectTrustStore } from "../../core/trust-manager.ts";
import { usageCostBreakdown } from "../../core/usage-totals.ts";
import { getBranchSelection } from "../../core/virtual-models.ts";
import { addMcpServerConfig } from "../../extensions/mcp/config.ts";
import type { ManagedRestart } from "../../extensions/restart/index.ts";
import { raceWithAbortSignal } from "../../utils/abort.ts";
import {
	entryVersion,
	getChangelogPath,
	getForkChangelog,
	getNewEntries,
	normalizeChangelogLinks,
	parseChangelog,
} from "../../utils/changelog.ts";
import { copyToClipboard, readClipboardFilePaths, readClipboardText } from "../../utils/clipboard.ts";
import { extensionForImageMimeType, readClipboardImage } from "../../utils/clipboard-image.ts";
import { isOfflineModeEnabled } from "../../utils/env-flags.ts";
import { flushStdout } from "../../utils/flush-stdout.ts";
import { beginProcessExit } from "../../utils/fs-watch.ts";
import { parseGitUrl } from "../../utils/git.ts";
import { ensureImageEncoders } from "../../utils/image-convert.ts";
import {
	getCwdRelativePath,
	getFileRevision,
	pathsEqual,
	resolveLinkUrl,
	resolvePath,
	shortenHomePath,
} from "../../utils/paths.ts";
import { killTrackedDetachedChildren } from "../../utils/shell.ts";
import { onHighlightLanguagesLoaded } from "../../utils/syntax-highlight.ts";
import { stripBom } from "../../utils/text.ts";
import { ensureTool, type ToolStatus } from "../../utils/tools-manager.ts";
import { checkForNewPiVersion, type LatestPiRelease } from "../../utils/version-check.ts";
import { reportBug } from "./bug-report.ts";
import { createChatViewport } from "./chat-viewport.ts";
import { ChatContainer } from "./components/activity.ts";
import { ArminComponent } from "./components/armin.ts";
import { AssistantMessageComponent, assistantPresentation } from "./components/assistant-message.ts";
import { BashExecutionComponent } from "./components/bash-execution.ts";
import { BranchSummaryMessageComponent } from "./components/branch-summary-message.ts";
import { CompactionSummaryMessageComponent } from "./components/compaction-summary-message.ts";
import { CustomEditor } from "./components/custom-editor.ts";
import { CustomEntryComponent } from "./components/custom-entry.ts";
import { CustomMessageComponent } from "./components/custom-message.ts";
import { disposeComponent } from "./components/dispose-component.ts";
import { DynamicBorder } from "./components/dynamic-border.ts";
import { EarendilAnnouncementComponent } from "./components/earendil-announcement.ts";
import { playArmin3d, playPiLogo3d, playRadius3d } from "./components/easter-egg-3d.lazy.ts";
import { ExtensionEditorComponent } from "./components/extension-editor.ts";
import { ExtensionInputComponent } from "./components/extension-input.ts";
import { ExtensionSelectorComponent } from "./components/extension-selector.ts";
import { FooterComponent, formatTokens } from "./components/footer.ts";
import { formatKeyText, keyDisplayText, keyHint, keyText, rawKeyHint } from "./components/keybinding-hints.ts";
import { LoginDialogComponent } from "./components/login-dialog.ts";
import { createMarkdownTransform } from "./components/markdown-transform.ts";
import { createMermaidMarkdownTransformer } from "./components/mermaid.ts";
import { ModelSelectorComponent } from "./components/model-selector.ts";
import {
	type AuthSelectorProvider,
	type AuthSelectorStatus,
	formatAuthSelectorProviderStatus,
	formatAuthSelectorProviderType,
	OAuthSelectorComponent,
} from "./components/oauth-selector.ts";
import { piLogoLines, piWordmark, supportsPiLogo } from "./components/pi-logo.ts";
import { createLoginMenuSelector } from "./components/radius-login-selector.ts";
import { ScopedModelsSelectorComponent } from "./components/scoped-models-selector.ts";
import { SessionSelectorComponent } from "./components/session-selector.ts";
import { SettingsSelectorComponent } from "./components/settings-selector.ts";
import { SkillInvocationMessageComponent } from "./components/skill-invocation-message.ts";
import {
	BranchSummaryStatusIndicator,
	CompactionStatusIndicator,
	formatPromptProgressMessage,
	IdleStatus,
	RetryStatusIndicator,
	type StatusIndicator,
	WorkingStatusIndicator,
} from "./components/status-indicator.ts";
import { ThemedText } from "./components/themed-text.ts";
import { ThinkingSelectorComponent } from "./components/thinking-selector.ts";
import { ToolExecutionComponent } from "./components/tool-execution.ts";
import { TreeSelectorComponent } from "./components/tree-selector.ts";
import { TrustSelectorComponent } from "./components/trust-selector.ts";
import { UserMessageComponent } from "./components/user-message.ts";
import { UserMessageSelectorComponent } from "./components/user-message-selector.ts";
import { editInExternalEditor, withExternalEditor } from "./external-editor.ts";
import { refreshModelCatalogs } from "./model-catalog-refresh.ts";
import { getModelSearchPenalty, getModelSearchText } from "./model-search.ts";
import { populatePendingQueue } from "./pending-messages.ts";
import { ProgramResumeReporter } from "./program-resume-reporter.ts";
import { type BlockedStatus, dialogBlockedStatus, ProgramStatusReporter } from "./program-status-reporter.ts";
import { shareSession } from "./session-share.ts";
import { InteractiveThemeController } from "./theme/theme-controller.ts";
import {
	createInteractiveTui,
	createInteractiveTuiReference,
	restoreMainScreen,
	saveMainScreen,
} from "./tui-renderer.ts";

export { createInteractiveTui, createInteractiveTuiReference } from "./tui-renderer.ts";

/** Interface for components that can be expanded/collapsed */
interface Expandable {
	setExpanded(expanded: boolean): void;
}

interface ActiveEditor extends EditorComponent {
	getCursor?(): { line: number; col: number };
}

interface WorkingStatusEditor extends EditorComponent {
	readonly embedWorkingStatus: boolean;
	setWorkingStatusIndicator(indicator: StatusIndicator | undefined): void;
}

/** Once control returns to the extension, errors belong to the command, not the TUI's fatal recovery path. */
function sessionHandoff(callback?: (ctx: ReplacedSessionContext) => Promise<void>) {
	const handoff = { started: false, withSession: callback };
	if (callback) {
		handoff.withSession = (ctx) => {
			handoff.started = true;
			return callback(ctx);
		};
	}
	return handoff;
}

/** A failed save can cancel the retry only while the outgoing session is still live. */
async function cancelOnSettingsWriteError(
	runtime: AgentSessionRuntime,
	replace: () => Promise<{ cancelled: boolean }>,
	onError: (error: SettingsPersistenceError) => Promise<{ cancelled: true }>,
): Promise<{ cancelled: boolean }> {
	const outgoing = runtime.session;
	const signal = runtime.dialogSignal;
	try {
		return await replace();
	} catch (error) {
		// A replacement is made current before rebind and withSession. Their errors still propagate.
		if (!(error instanceof SettingsPersistenceError) || runtime.session !== outgoing || signal.aborted) throw error;
		return onError(error);
	}
}

function isEmbeddedStatus(editor: EditorComponent): editor is WorkingStatusEditor {
	return (
		"embedWorkingStatus" in editor &&
		editor.embedWorkingStatus === true &&
		"setWorkingStatusIndicator" in editor &&
		typeof editor.setWorkingStatusIndicator === "function"
	);
}

function isExpandable(obj: unknown): obj is Expandable {
	return typeof obj === "object" && obj !== null && "setExpanded" in obj && typeof obj.setExpanded === "function";
}

function addChatActivity(container: Container, component: Component): void {
	if (container instanceof ChatContainer) container.addActivity(component);
	else container.addChild(component);
}

function usageSourceLabel({ label, note, runs, activeRuns, partial }: SessionUsageSource): string {
	const counts = [];
	if (runs !== undefined) counts.push(`${runs} ${runs === 1 ? "run" : "runs"}`);
	if (activeRuns !== undefined && activeRuns > 0) counts.push(`${activeRuns} active`);
	const qualifier = note || counts.join(", ");
	return `${label}${qualifier ? ` (${qualifier})` : ""}${partial && !/\bpartial\b/i.test(qualifier) ? " (partial)" : ""}`;
}

function formatUsageSubtotal(label: string, usage: Usage): string {
	const prompt = usage.input + usage.cacheRead + usage.cacheWrite;
	const tokens = prompt + usage.output;
	const hit = prompt > 0 ? `, ${((usage.cacheRead / prompt) * 100).toFixed(1)}% cache hit` : "";
	const detail = tokens > 0 ? ` ${theme.fg("dim", `(${formatTokens(tokens)} tokens${hit})`)}` : "";
	return `\n${theme.fg("dim", `${label}:`)} $${usage.cost.total.toFixed(3)}${detail}`;
}

function formatUsageRows(rows: ReturnType<typeof usageCostBreakdown>): string {
	return rows
		.map(
			(entry) =>
				`\n  ${theme.fg("dim", `${entry.key}:`)} $${entry.cost.toFixed(3)} ${theme.fg("dim", `(${formatTokens(entry.tokens)} tokens)`)}`,
		)
		.join("");
}

function hasSessionConversation(sessionManager: SessionManager): boolean {
	if (sessionManager.buildSessionContext().messages.length > 0) return true;
	return sessionManager
		.getEntries({ images: "defer" })
		.some(
			(entry) =>
				entry.type === "message" ||
				entry.type === "custom_message" ||
				entry.type === "branch_summary" ||
				entry.type === "compaction",
		);
}

export function formatEmptySessionResumeHint(sessions: readonly SessionInfo[]): string | undefined {
	if (sessions.length === 0) return undefined;
	const latest = sessions[0]!;
	const rawLabel = (latest.name ?? latest.firstMessage ?? "").replace(/\s+/g, " ").trim();
	const codePoints = Array.from(rawLabel);
	const label = codePoints.length > 60 ? `${codePoints.slice(0, 57).join("")}...` : rawLabel;
	const countPrefix =
		sessions.length === 1
			? "1 saved session in this directory"
			: `${sessions.length} saved sessions in this directory`;
	const latestSuffix = label ? ` (latest: "${label}")` : "";
	return `${countPrefix}${latestSuffix}. Run /resume to continue.`;
}

class ConditionalSpacer extends Spacer {
	private readonly isVisible: () => boolean;

	constructor(isVisible: () => boolean, lines = 1) {
		super(lines);
		this.isVisible = isVisible;
	}

	override render(width: number): readonly string[] {
		return this.isVisible() ? super.render(width) : [];
	}
}

class ExpandableText extends ThemedText implements Expandable {
	private readonly state: { expanded: boolean };

	constructor(
		getCollapsedText: () => string,
		getExpandedText: () => string,
		expanded = false,
		paddingX = 0,
		paddingY = 0,
	) {
		const state = { expanded };
		super(() => (state.expanded ? getExpandedText() : getCollapsedText()), paddingX, paddingY);
		this.state = state;
	}

	setExpanded(expanded: boolean): void {
		this.state.expanded = expanded;
		this.invalidate();
	}
}

/** The built-in header. Clicking its logo (the first two lines, after one column of padding) plays an easter egg. */
class BuiltInHeader extends ExpandableText {
	onLogoClick: ((column: number, row: number) => void) | undefined;

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type !== "click" || event.y > 1 || event.x < 1 || event.x > 4 || !this.onLogoClick) return undefined;
		this.onLogoClick(event.screenX - event.x + 1, event.screenY - event.y);
		return { handled: true };
	}
}

type ExtensionDialogComponent = Component & { dispose?(): void };

type UserInput = string | QueuedPrompt;

type CompactionQueuedMessage = QueuedPrompt & {
	mode: "steer" | "followUp";
};

type EditorSubmission = {
	prompt: CompactionQueuedMessage;
	kind: "pending" | "accepted" | "rejected" | "recovered";
};

function rejectedPrompts(submissions: ReadonlySet<EditorSubmission>): CompactionQueuedMessage[] {
	return [...submissions].flatMap(({ prompt, kind }) => (kind === "rejected" ? [prompt] : []));
}

function sameQueuedPrompts(previous: QueuedPrompt[], current: QueuedPrompt[]): boolean {
	return (
		previous.length === current.length &&
		previous.every((prompt, index) => {
			const next = current[index];
			if (next.text !== prompt.text) return false;
			const before = prompt.attachments ?? prompt.images ?? [];
			const after = next.attachments ?? next.images ?? [];
			return before.length === after.length && before.every((part, partIndex) => part === after[partIndex]);
		})
	);
}

const HUMAN_ORIGIN: MessageOrigin = { kind: "human" };
const UNKNOWN_ORIGIN: MessageOrigin = { kind: "unknown" };

function isHumanQueuedPrompt(prompt: QueuedPrompt): boolean {
	return prompt.origin?.kind === "human";
}

function normalizeRestoredPendingInput(input: UserInput): QueuedPrompt {
	if (typeof input === "string") return { text: input, origin: UNKNOWN_ORIGIN };
	return input.origin ? input : { ...input, origin: UNKNOWN_ORIGIN };
}

function normalizeRestoredCompactionPrompt(prompt: CompactionQueuedMessage): CompactionQueuedMessage {
	return prompt.origin ? prompt : { ...prompt, origin: UNKNOWN_ORIGIN };
}

function normalizeRestoredEditorPrompt(prompt: CompactionQueuedMessage): CompactionQueuedMessage {
	return prompt.origin ? prompt : { ...prompt, origin: HUMAN_ORIGIN };
}

function isCompactionQueuedMessage(value: unknown): value is CompactionQueuedMessage {
	return isQueuedPrompt(value) && "mode" in value && (value.mode === "steer" || value.mode === "followUp");
}

type EscapeOverride = "compaction" | "retry" | "branchSummary";

const MEDIA_MARKER = /\[(?:image|audio|video|document) #\d+\]/g;

/** Only markers belonging to this draft carry media. Use their edited order, not the order of registration. */
function readDraft(
	text: string,
	attachments: Map<string, MediaContent> | undefined,
	markers: readonly string[] | undefined,
): QueuedPrompt {
	if (!attachments?.size || !markers?.length) return { text };
	const media: MediaContent[] = [];
	const remaining = new Set(markers);
	const caption = text.replace(MEDIA_MARKER, (marker) => {
		const part = attachments.get(marker);
		if (!part || !remaining.delete(marker)) return marker;
		media.push(part);
		return "";
	});
	return { text: caption.trim(), ...promptAttachments(media.length ? media : undefined) };
}

type CompactionCostNotice = {
	type: "compaction_cost";
	kind: "compaction" | "branch_summary";
	usage: Usage;
};

/** Live errors and warnings have no journal entry. Keep their position when paging the surrounding entries. */
class TranscriptDiagnostic extends Container {
	afterId: string | null;

	constructor(session: AgentSession, pending: TranscriptDiagnostic[] | undefined, ...rows: Component[]) {
		super();
		this.afterId = session.sessionManager.getLeafId();
		pending?.push(this);
		for (const row of rows) this.addChild(row);
	}
}

type RenderSessionItem =
	| AgentMessage
	| Extract<SessionEntry, { type: "custom" | "usage" }>
	| CompactionCostNotice
	| TranscriptDiagnostic;

function isCustomSessionEntry(item: RenderSessionItem): item is Extract<SessionEntry, { type: "custom" }> {
	return "type" in item && item.type === "custom";
}

function isCompactionCostNotice(item: RenderSessionItem): item is CompactionCostNotice {
	return "type" in item && item.type === "compaction_cost";
}

function isUsageSessionEntry(item: RenderSessionItem): item is Extract<SessionEntry, { type: "usage" }> {
	return "type" in item && item.type === "usage";
}

const HYDRATE_FULLSCREEN_TRANSCRIPT_ENTRIES = 250;
const HYDRATE_SCROLL_THRESHOLD_ROWS = 80;
const MAX_TURN_BOUNDARY_LOOKBACK_ENTRIES = 64;

function sameWarmRun(a: UsageEntry, b: UsageEntry): boolean {
	return !a.cacheWarmMissed && !b.cacheWarmMissed && a.note === b.note;
}

function disposePendingTools(pendingTools: Map<string, ToolExecutionComponent> | undefined): void {
	if (!pendingTools) return;
	for (const component of pendingTools.values()) {
		component.dispose();
	}
	pendingTools.clear();
}

function disposeChatContainer(chatContainer: Container | undefined, preserve?: ReadonlySet<Component>): void {
	if (!chatContainer) return;
	const disposeSubtree = (component: Component): void => {
		if (preserve?.has(component)) return;
		if (disposeComponent(component)) return;
		if (component instanceof Container) {
			for (const child of component.children) disposeSubtree(child);
		}
	};
	for (const child of chatContainer.children) disposeSubtree(child);
	chatContainer.clear();
}

function disposeTranscript(
	chatContainer: Container | undefined,
	pendingTools: Map<string, ToolExecutionComponent> | undefined,
): void {
	const pending = pendingTools ? new Set(pendingTools.values()) : undefined;
	disposePendingTools(pendingTools);
	disposeChatContainer(chatContainer, pending);
}

/** Keep the spacer and total together so adjacent notices can join at either end of the transcript. */
class CacheWarmingNotice extends Container {
	private readonly entry: UsageEntry;
	private cost: number;

	constructor(entry: UsageEntry) {
		super();
		this.entry = entry;
		this.cost = entry.usage.cost.total;
		this.addChild(new Spacer(1));
		this.addChild(
			new ThemedText(
				() => theme.fg("dim", formatCacheWarmingUsage(this.cost, entry.note, entry.cacheWarmMissed)),
				1,
				0,
			),
		);
	}

	merge(other: UsageEntry | CacheWarmingNotice): boolean {
		const entry = other instanceof CacheWarmingNotice ? other.entry : other;
		if (!sameWarmRun(this.entry, entry)) return false;
		this.cost += other instanceof CacheWarmingNotice ? other.cost : entry.usage.cost.total;
		this.invalidate();
		return true;
	}
}

interface TranscriptIndex {
	omitted: ReadonlySet<string>;
	/** Distance to the start of an indivisible group, unaffected by trimming earlier history. */
	unitOffsets: WeakMap<SessionEntry, number>;
	cacheMisses?: Map<AssistantMessage, CacheMiss>;
}

function indexTranscript(entries: readonly SessionEntry[], paged = false): TranscriptIndex {
	let lastAssistantIndex = -1;
	const latestEdits = new Map<string, { entry: ContextEditEntry; index: number }>();
	const omitted = new Set<string>();
	const calls = new Map<string, number>();
	const unitEnds = new Map<number, number>();
	let lastGrouped = -1;
	for (let i = 0; i < entries.length; i++) {
		const entry = entries[i]!;
		if (
			(entry.type === "custom_message" && !entry.display) ||
			(entry.type === "message" && entry.message.role === "custom" && !entry.message.display)
		) {
			// Never materialize hidden extension payloads, including deferred images.
			omitted.add(entry.id);
		} else if (entry.type === "context_edit") {
			latestEdits.set(entry.targetId, { entry, index: i });
		} else if (entry.type === "message" && entry.message.role === "assistant") {
			lastAssistantIndex = i;
			if (!paged) continue;
			for (const id of journalToolCallIds(entry.message)) calls.set(id, i);
		} else if (paged && entry.type === "message" && entry.message.role === "toolResult") {
			// Hook cards may be journaled between a call and any of its parallel results.
			const owner = calls.get(entry.message.toolCallId);
			if (owner !== undefined) {
				unitEnds.set(owner, i);
				lastGrouped = i;
			}
			calls.delete(entry.message.toolCallId);
		}
	}
	const unitOffsets = new WeakMap<SessionEntry, number>();
	let start = 0;
	let end = -1;
	const omittedToolCallIds = new Set<string>();
	// Resolve overlapping ranges while applying the existing error-omission pass.
	const limit = latestEdits.size ? entries.length : lastGrouped + 1;
	for (let i = 0; i < limit; i++) {
		const entry = entries[i]!;
		if (i > end) start = i;
		else unitOffsets.set(entry, i - start);
		end = Math.max(end, unitEnds.get(i) ?? -1);
		const latestEdit = latestEdits.get(entry.id);
		if (
			entry.type === "message" &&
			entry.message.role === "assistant" &&
			latestEdit?.entry.replacement === null &&
			((entry.message.stopReason === "error" && i < lastAssistantIndex) ||
				(entry.message.stopReason === "length" &&
					hasSameTurnCompactedLengthReplacement(entries, i, latestEdit.index)))
		) {
			omitted.add(entry.id);
			for (const id of journalToolCallIds(entry.message)) omittedToolCallIds.add(id);
		} else if (
			entry.type === "message" &&
			entry.message.role === "toolResult" &&
			omittedToolCallIds.has(entry.message.toolCallId) &&
			latestEdit?.entry.replacement === null
		) {
			omitted.add(entry.id);
		}
	}
	return { omitted, unitOffsets };
}

function hasSameTurnCompactedLengthReplacement(
	entries: readonly SessionEntry[],
	assistantIndex: number,
	editIndex: number,
): boolean {
	if (editIndex <= assistantIndex) return false;
	for (let j = assistantIndex + 1; j < editIndex; j++) {
		const between = entries[j]!;
		if (between.type === "message" && (between.message.role === "user" || between.message.role === "bashExecution")) {
			return false;
		}
	}
	let compactIndex = -1;
	for (let j = editIndex + 1; j < entries.length; j++) {
		const next = entries[j]!;
		if (next.type === "compaction") {
			compactIndex = j;
			break;
		}
		if (next.type === "message" && (next.message.role === "user" || next.message.role === "bashExecution")) {
			return false;
		}
	}
	if (compactIndex < 0) return false;
	for (let j = compactIndex + 1; j < entries.length; j++) {
		const next = entries[j]!;
		if (next.type === "custom_message") return false;
		if (next.type !== "message") continue;
		if (next.message.role === "user" || next.message.role === "bashExecution" || next.message.role === "custom") {
			return false;
		}
		if (next.message.role === "assistant") return true;
	}
	return false;
}

function projectSessionEntriesToRenderItems(
	entries: readonly SessionEntry[],
	omittedEntryIds: ReadonlySet<string> = new Set(),
	diagnostics?: ReadonlyMap<string | null, TranscriptDiagnostic[]>,
	transcriptExit = false,
): {
	items: RenderSessionItem[];
	sourceEntries: Map<AgentMessage, SessionEntry>;
} {
	const sourceEntries = new Map<AgentMessage, SessionEntry>();
	const visible = omittedEntryIds.size > 0 ? entries.filter((entry) => !omittedEntryIds.has(entry.id)) : entries;
	const project = (entry: SessionEntry, source: SessionEntry): RenderSessionItem[] => {
		if (entry.type === "custom" || (entry.type === "usage" && entry.kind === "cache_warm")) {
			return [entry];
		}
		const messages = sessionEntryToContextMessages(entry);
		for (const msg of messages) {
			sourceEntries.set(msg, source);
		}
		if ((entry.type === "compaction" || entry.type === "branch_summary") && entry.usage && messages.length > 0) {
			return [...messages, { type: "compaction_cost", kind: entry.type, usage: entry.usage }];
		}
		return messages;
	};
	const hydrated = transcriptExit ? visible : materializeJournalEntries(visible);
	if (!diagnostics?.size)
		return { items: hydrated.flatMap((entry, index) => project(entry, visible[index]!)), sourceEntries };
	// A context edit can hide a failed reply without hiding the diagnostic printed after it.
	const items: RenderSessionItem[] = [];
	if (entries[0]?.parentId === null) {
		for (const row of diagnostics.get(null) ?? []) items.push(row);
	}
	let next = 0;
	for (const entry of entries) {
		if (!omittedEntryIds.has(entry.id)) items.push(...project(hydrated[next++]!, entry));
		const rows = diagnostics.get(entry.id);
		if (rows) for (const row of rows) items.push(row);
	}
	return { items, sourceEntries };
}

function transcriptExitMessage(message: AgentMessage, entry: SessionEntry, needsImageData: boolean): AgentMessage {
	if (!hasDeferredJournalImages(entry)) return message;
	const projected = needsImageData ? materializeJournalEntry(entry) : previewJournalEntryForTranscriptExit(entry);
	return sessionEntryToContextMessages(projected)[0] ?? message;
}

// Error codes on stdin, stdout or stderr that mean the terminal is gone:
// EIO: tty reads/ioctls from an orphaned background process group, or writes after hangup.
// ENOTTY: the tty was revoked (macOS) and stdin is no longer a terminal.
// EPIPE: writes after the reader closed. On Windows this is how a dead console host (conhost,
// OpenConsole) shows up: no signal is sent, every later write fails and input stops.
const DEAD_TERMINAL_ERROR_CODES = new Set(["EIO", "EPIPE", "ENOTCONN", "ENOTTY"]);

function isDeadTerminalError(error: unknown): boolean {
	if (!error || typeof error !== "object" || !("code" in error)) {
		return false;
	}
	const code = (error as NodeJS.ErrnoException).code;
	return code !== undefined && DEAD_TERMINAL_ERROR_CODES.has(code);
}

// How long session cleanup may run after the terminal is lost. Nobody is left to press Ctrl+C or
// close the window, so a hung session_shutdown handler must not keep a headless pi alive (#4144).
const TERMINAL_LOST_EXIT_TIMEOUT_MS = 5000;

export function formatCrashExtensionHint(extensionMatches: readonly string[] | undefined): string | undefined {
	const matches = Array.isArray(extensionMatches)
		? extensionMatches.filter((match): match is string => typeof match === "string" && match.length > 0)
		: [];
	if (matches.length === 0) return undefined;
	const quoted = matches.map((match) => `\`${match}\``);
	const labels =
		quoted.length === 1
			? quoted[0]
			: quoted.length === 2
				? quoted.join(" and ")
				: `${quoted.slice(0, -1).join(", ")}, and ${quoted[quoted.length - 1]}`;
	const noun = matches.length === 1 ? "extension" : "extensions";
	const pronoun = matches.length === 1 ? "it" : "them";
	return `A stack frame came from loaded ${noun} ${labels}, which may be involved. Try disabling ${pronoun} with \`${APP_NAME} config\`, or run \`${APP_NAME} -ne\` to confirm.`;
}

const ANTHROPIC_SUBSCRIPTION_AUTH_WARNING =
	"Anthropic subscription auth is active. Third-party harness usage draws from extra usage and is billed per token, not your Claude plan limits. Manage extra usage at https://claude.ai/settings/usage. Disable this warning in /settings.";

function isAnthropicSubscriptionAuthKey(apiKey: string | undefined): boolean {
	return typeof apiKey === "string" && apiKey.startsWith("sk-ant-oat");
}

function isUnknownModel(model: Model<any> | undefined): boolean {
	return !!model && model.provider === "unknown" && model.id === "unknown" && model.api === "unknown";
}

function quoteIfNeeded(value: string): string {
	if (value.length > 0 && !/[^a-zA-Z0-9_\-./~:@]/.test(value)) {
		return value;
	}
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Arguments that open the session in a new process, or undefined while the session has no file to open. */
function getResumeArgs(sessionManager: SessionManager): string[] | undefined {
	if (!sessionManager.isPersisted()) return undefined;

	const sessionFile = sessionManager.getSessionFile();
	if (!sessionFile || !fs.existsSync(sessionFile)) return undefined;

	const args = [APP_NAME];
	const effectiveAgentDir = sessionManager.getAgentDir();
	if (!usesDefaultAgentDir(effectiveAgentDir)) {
		args.push("--agent-dir", resolvePath(effectiveAgentDir));
	}
	const customSessionDir = sessionManager.getCustomSessionDir();
	if (customSessionDir) {
		args.push("--session-dir", customSessionDir);
	}
	// An ID only finds files in the session directory; a file opened from elsewhere is resumed by its path.
	const inSessionDir = pathsEqual(path.dirname(sessionFile), sessionManager.getSessionDir());
	args.push("--session", inSessionDir ? sessionManager.getSessionId() : sessionFile);
	return args;
}

/** The resume command as shell text for the user to copy. */
export function formatResumeCommand(sessionManager: SessionManager): string | undefined {
	if (!process.stdout.isTTY) return undefined;
	return getResumeArgs(sessionManager)?.map(quoteIfNeeded).join(" ");
}

/**
 * The command a terminal runs to bring this session back (OSC 7577): the command printed on exit plus the
 * restriction and resource flags pi was started with, run in the session's directory. Undefined, so the terminal
 * clears it, when there is no session file, or when flags were typed in another directory than the session's:
 * a relative path in them would point elsewhere, and a session without its restrictions must not come back.
 */
export function getProgramResumeCommand(
	sessionManager: SessionManager,
	resumeFlags: readonly string[],
): ProgramResumeCommand | undefined {
	const argv = getResumeArgs(sessionManager);
	if (!argv) return undefined;
	const cwd = sessionManager.getCwd();
	// pi never changes its working directory, so it is still the one the flags were typed in.
	if (resumeFlags.length > 0 && !pathsEqual(cwd, process.cwd())) return undefined;
	return { argv: [...argv, ...resumeFlags], cwd };
}

function hasDefaultModelProvider(providerId: string): providerId is keyof typeof defaultModelPerProvider {
	return providerId in defaultModelPerProvider;
}

function llamaCppPostLoginGuidance(
	actionLabel: string,
	availableModelCount: number,
): { status?: string; error?: string } {
	return availableModelCount === 0
		? {
				error: `${actionLabel}. No llama.cpp models are available. Use /llama to download or load a model, then /model to select it.`,
			}
		: {
				status: `${actionLabel}. Use /model to select a llama.cpp model.`,
			};
}

type LoginProviderCompletionOption = {
	id: string;
	name: string;
	authTypes: AuthSelectorProvider["authType"][];
	subscription?: boolean;
};

const RADIUS_LOGIN_INTRO = "Radius is a service crafted for Pi by the builders of Pi, Earendil Works";
// The Pi to Radius intro (easter-egg-radius.ts) is off: it plays neither on startup nor through /radius.
const RADIUS_INTRO_ENABLED = false;

const AUTH_TYPE_ORDER = { oauth: 0, api_key: 1 } satisfies Record<AuthSelectorProvider["authType"], number>;

function createFuzzyAutocompleteItems<T>(
	items: T[],
	prefix: string,
	getSearchText: (item: T) => string,
	toAutocompleteItem: (item: T) => AutocompleteItem,
	getPenalty?: (item: T) => number,
): AutocompleteItem[] | null {
	const filtered = fuzzyFilter(items, prefix, getSearchText, getPenalty);
	if (filtered.length === 0) return null;
	return filtered.map(toAutocompleteItem);
}

function getLoginProviderCompletionOptions(
	providerOptions: readonly AuthSelectorProvider[],
): LoginProviderCompletionOption[] {
	const byId = new Map<string, LoginProviderCompletionOption>();
	for (const provider of providerOptions) {
		const existing = byId.get(provider.id);
		if (existing) {
			if (!existing.authTypes.includes(provider.authType)) {
				existing.authTypes.push(provider.authType);
				existing.authTypes.sort((a, b) => AUTH_TYPE_ORDER[a] - AUTH_TYPE_ORDER[b]);
			}
			continue;
		}
		byId.set(provider.id, {
			id: provider.id,
			name: provider.name,
			authTypes: [provider.authType],
			subscription: provider.subscription,
		});
	}
	return Array.from(byId.values()).sort(compareProviders);
}

function getLoginProviderSearchText(provider: LoginProviderCompletionOption): string {
	const authTypes = provider.authTypes
		.map((authType) => `${authType} ${formatAuthSelectorProviderType(authType, provider.subscription)}`)
		.join(" ");
	return `${provider.id} ${provider.name} ${authTypes}`;
}

function formatLoginProviderCompletionDescription(provider: LoginProviderCompletionOption): string {
	const authTypes = provider.authTypes
		.map((authType) => formatAuthSelectorProviderType(authType, provider.subscription))
		.join("/");
	return provider.name === provider.id ? authTypes : `${provider.name} · ${authTypes}`;
}

/**
 * Options for InteractiveMode initialization.
 */
export interface InteractiveModeOptions {
	/** Managed Node CLI lifecycle only; absent for SDK hosts and standalone binaries. */
	managedRestart?: ManagedRestart;
	restartStartup?: (stage: RestartStartupStage) => void;
	restartStartupProgress?: (stage: RestartStartupStage, completed: number) => void;
	/** Providers that were migrated to auth.json (shows warning) */
	migratedProviders?: string[];
	/** Diagnostics collected before the interactive TUI was initialized. */
	startupDiagnostics?: AgentSessionRuntimeDiagnostic[];
	/** Warning message if session model couldn't be restored */
	modelFallbackMessage?: string;
	/** Cwd to trust after reload if it gained a .pi directory during this implicitly trusted session. */
	autoTrustOnReloadCwd?: string;
	/** Initial message to send on startup (can include @file content) */
	initialMessage?: string;
	/** Images to attach to the initial message */
	initialImages?: ImageContent[];
	/** Ordered media for the initial message, replacing initialImages. */
	initialAttachments?: MediaContent[];
	/** Additional messages to send after the initial message */
	initialMessages?: string[];
	/** Origin for startup initialMessage / initialMessages. Defaults to `{ kind: "unknown" }`. */
	initialOrigin?: MessageOrigin;
	/** Force verbose startup (overrides quietStartup setting) */
	verbose?: boolean;
	/** TUI layout mode. */
	tuiMode?: TuiMode;
	/** Initial interactive theme setting for this invocation. */
	initialThemeSetting?: string;
	/** Terminal implementation. Defaults to the current process terminal. */
	terminal?: Terminal;
	/**
	 * Token the terminal set in `OSC7577_TOKEN`, taken out of the environment before any child process starts.
	 * When set, pi tells the terminal how to resume the session after the terminal restarts.
	 */
	programResumeToken?: string;
	/** Restriction and resource flags as typed (`Args.resumeFlags`), repeated in the OSC 7577 resume command. */
	programResumeFlags?: readonly string[];
}

/** Pi's own changelog entries to show at startup, and what the condensed notice calls the update. */
interface ChangelogUpdate {
	label: string;
	markdown: string;
}

interface ExtensionChangelogUpdate {
	name: string;
	version: string;
	markdown: string;
}

export class InteractiveMode {
	private runtimeHost: AgentSessionRuntime;
	private renderer: TuiMainScreen | TuiAltScreen;
	private ui: TUI;
	private loadedResourcesContainer: Container;
	private chatContainer: ChatContainer;
	private documentContainer: Container;
	private transcriptScrollView: TuiLayouts.ScrollView | undefined;
	private fullscreenLayoutRoot: Component | undefined;
	private pendingSummaryContainer: Container;
	private pendingMessagesContainer: Container;
	private statusContainer: Container;
	private defaultEditor: CustomEditor;
	private editor: ActiveEditor;
	private editorComponentFactory: EditorFactory | undefined;
	private autocompleteProvider: AutocompleteProvider | undefined;
	private autocompleteProviderWrappers: AutocompleteProviderFactory[] = [];
	private fdPath: string | undefined;
	private editorContainer: Container;
	private activeSelectorToken?: object;
	private activeSelectorDispose?: () => void;
	private footer: FooterComponent;
	private footerContainer: Container;
	private footerDataProvider: FooterDataProvider;
	// Stored so the same manager can be injected into custom editors, selectors, and extension UI.
	private keybindings: KeybindingsManager;
	private version: string;
	private isInitialized = false;
	private onInputCallback?: (input: UserInput) => void;
	private pendingUserInputs: UserInput[] = [];
	private readonly editorSubmissions = new Set<EditorSubmission>();
	private draftAttachments?: Map<string, MediaContent>;
	private restoredInputPaused = false;
	private heldTerminalInput: string[] = [];
	private readonly guardWorkingSessionInput = (data: string) => {
		if (!this.session.workingSessionGate.reserved) return undefined;
		this.session.workingSessionGate.invalidate("Terminal input arrived during native save");
		this.heldTerminalInput.push(data);
		if (this.heldTerminalInput.length === 1) {
			void this.session.workingSessionGate.waitForRelease().then(() => {
				const input = this.heldTerminalInput.splice(0);
				setImmediate(() => {
					for (const data of input) this.ui.dispatchInput(data);
				});
			});
		}
		this.showStatus("Saving session; input will resume after release");
		return { consume: true };
	};
	private activeStatusIndicator: StatusIndicator | undefined = undefined;
	private readonly idleStatus = new IdleStatus();
	private workingMessage: string | undefined = undefined;
	private prefillProgressMessage: string | undefined = undefined;
	private turnHasAssistantDelta = false;
	private workingVisible = true;
	private workingIndicatorOptions: WorkingIndicatorOptions | undefined = undefined;
	private readonly defaultWorkingMessage = "Working";
	private readonly defaultHiddenThinkingLabel = "Thinking...";
	private hiddenThinkingLabel = this.defaultHiddenThinkingLabel;

	private lastSigintTime = 0;
	private lastEscapeTime = 0;
	private changelogUpdate: ChangelogUpdate | undefined = undefined;
	private extensionChangelogUpdates: ExtensionChangelogUpdate[] = [];
	private startupNoticesShown = false;
	private anthropicSubscriptionWarningShown = false;

	// Status line tracking (for mutating immediately-sequential status updates)
	private lastStatusSpacer: Spacer | undefined = undefined;
	private lastStatusText: ThemedText | undefined = undefined;
	private lastStatusMessage = { text: "" };
	private managedToolStatusStarted = false;

	// Streaming message tracking
	private streamingComponent: AssistantMessageComponent | undefined = undefined;
	private streamingMessage: AssistantMessage | undefined = undefined;

	// Rows of the current run whose results are not saved yet, by tool call ID. Transcript rebuilds place these rows
	// instead of re-creating them from history, which lacks their partial output, timer and unsaved result.
	private pendingTools = new Map<string, ToolExecutionComponent>();

	// Tool output expansion state
	private toolOutputExpanded = false;
	private compactView: CompactView;

	// Thinking block visibility state
	private hideThinkingBlock = false;
	private outputPad = 1;
	private readonly mermaidMarkdownTransformer: MarkdownTransformer = createMermaidMarkdownTransformer({
		getMode: () => this.settingsManager.getMermaidRenderingMode(),
		theme,
	});

	// Skill commands: command name -> skill file path
	private skillCommands = new Map<string, string>();

	// Agent subscription unsubscribe function
	private unsubscribe?: () => void;
	private signalCleanupHandlers: Array<() => void> = [];

	// Track if editor is in bash mode (text starts with !)
	private isBashMode = false;

	// Track current bash execution component
	private bashComponent: BashExecutionComponent | undefined = undefined;

	// Track pending bash components (shown in pending area, moved to chat on submit)
	private pendingBashComponents: BashExecutionComponent[] = [];

	private readonly escapeOverrides = new Map<EscapeOverride, () => void>();

	// Auto-retry state
	private lastFailedTurnComponents: Component[] = [];
	private activeRetryErrorComponents: Component[] = [];

	// Messages queued while compaction is running
	private compactionQueuedMessages: CompactionQueuedMessage[] = [];

	// Older branch entries deferred above the mounted fullscreen transcript window
	private deferredSessionEntries: SessionEntry[] = [];
	private deferredDiagnostics = new Map<string | null, TranscriptDiagnostic[]>();
	private pendingMessageDiagnostics?: TranscriptDiagnostic[];
	private transcriptIndex = indexTranscript([]);
	private transcriptPrefixIndex = 0;
	private hydratingDeferredTranscript = false;

	// Shutdown state
	private shutdownRequested = false;
	private emptySessionResumeHintController: AbortController | undefined = undefined;
	private unsubscribeHighlightLanguages: (() => void) | undefined = undefined;
	private packageUpdateCheckImmediate: ReturnType<typeof setImmediate> | undefined = undefined;

	/** Reports working, blocked, done, and error states to terminals that support OSC 7501. */
	private readonly programStatus = new ProgramStatusReporter(
		() => this.ui.terminal,
		() => this.sessionManager.getSessionName(),
	);

	/** Reports how to resume the session to terminals that support OSC 7577. Undefined without a token. */
	private readonly programResume: ProgramResumeReporter | undefined;

	/** The `/bug` hint is shown at most once per session so error output stays readable. */
	private bugReportHintShown = false;
	private installChangeWarningShown = false;

	// Extension UI state
	// Extension dialogs shown in the editor slot (select, confirm, input, editor, inline custom).
	// The last entry is visible; see pushExtensionDialog().
	private extensionDialogs: Array<{ component: ExtensionDialogComponent; blocked: BlockedStatus | undefined }> = [];
	/** Numbers the program status sources of blocking overlays, so closing one keeps the others. */
	private nextBlockingOverlayId = 0;
	private extensionTerminalInputSubscriptions = new Set<{
		handler: (data: string) => { consume?: boolean; data?: string } | undefined;
		unsubscribe: () => void;
	}>();

	// Extension widgets (components rendered above/below the editor)
	private extensionWidgetsAbove = new Map<string, Component & { dispose?(): void }>();
	private extensionWidgetsBelow = new Map<string, Component & { dispose?(): void }>();
	private widgetContainerAbove!: Container;
	private widgetContainerBelow!: Container;

	// Custom footer from extension (undefined = use built-in footer)
	private customFooter: (Component & { dispose?(): void }) | undefined = undefined;

	// Header container that holds the built-in or custom header
	private headerContainer: Container;

	// Built-in header (logo + keybinding hints + changelog)
	private builtInHeader: Component | undefined = undefined;

	// Custom header from extension (undefined = use built-in header)
	private customHeader: (Component & { dispose?(): void }) | undefined = undefined;

	private options: InteractiveModeOptions;
	private readonly onRightClickPaste = (): void => {
		void this.handleRightClickPaste();
	};
	private autoTrustOnReloadCwd: string | undefined;
	private themeController: InteractiveThemeController;

	// Convenience accessors
	private get session(): AgentSession {
		return this.runtimeHost.session;
	}

	private get runtimeExiting(): boolean {
		return this.session.workingSessionGate.lifecycle.exiting;
	}

	private get dialogSignal(): AbortSignal | undefined {
		return this.runtimeHost.dialogSignal;
	}
	private get agent() {
		return this.session.agent;
	}
	private get sessionManager() {
		return this.session.sessionManager;
	}

	private get settingsManager() {
		return this.session.settingsManager;
	}

	constructor(runtimeHost: AgentSessionRuntime, options: InteractiveModeOptions = {}) {
		this.runtimeHost = runtimeHost;
		setCapabilityOverrides(this.settingsManager.getTerminalCapabilityOverrides());
		let tuiMode = options.tuiMode ?? this.settingsManager.getTuiMode();
		const savedMode = this.session.workingSessionMode;
		if (savedMode?.kind === "tui") {
			const data = savedMode.data;
			if (
				!data ||
				typeof data !== "object" ||
				!("tuiMode" in data) ||
				(data.tuiMode !== "regular" && data.tuiMode !== "fullscreen")
			)
				throw new Error("Invalid native TUI working-session mode");
			tuiMode = data.tuiMode;
		}
		this.options = { ...options, tuiMode };
		const startupOrigin = options.initialOrigin ?? UNKNOWN_ORIGIN;
		if ((options.initialAttachments ?? options.initialImages)?.length) this.options.initialMessage ??= "";
		if (this.options.initialMessage !== undefined) {
			this.pendingUserInputs.push({ text: this.options.initialMessage, origin: startupOrigin });
		}
		if (options.initialMessages) {
			this.pendingUserInputs.push(...options.initialMessages.map((text) => ({ text, origin: startupOrigin })));
		}
		this.autoTrustOnReloadCwd = options.autoTrustOnReloadCwd;
		if (options.programResumeToken) {
			this.programResume = new ProgramResumeReporter(
				options.programResumeToken,
				() => this.ui.terminal,
				() => getProgramResumeCommand(this.sessionManager, options.programResumeFlags ?? []),
			);
		}
		this.runtimeHost.setBeforeSessionInvalidate(() => {
			InteractiveMode.cancelEmptySessionResumeHint(this);
			if (!this.isShuttingDown) this.clearStatusIndicator();
			this.resetExtensionUI();
		});
		this.runtimeHost.setRebindSession(async () => {
			await this.rebindCurrentSession({ renderBeforeBind: true });
			if (this.runtimeExiting) return;
			this.themeController.applyFromSettings();
			this.showRuntimeDiagnostics(this.runtimeHost.takeUnreportedDiagnostics());
		});
		this.version = VERSION;
		this.renderer = createInteractiveTui({
			tuiMode,
			showHardwareCursor: this.settingsManager.getShowHardwareCursor(),
			logDirectory: getAgentDir(),
			terminal: options.terminal,
			scrollToEndIndicatorChrome: () => this.widgetContainerAbove,
			onRightClickPaste: this.onRightClickPaste,
			fullscreenCopyOnSelect: this.settingsManager.getFullscreenCopyOnSelect(),
			fullscreenWheelScrollLines: this.settingsManager.getFullscreenWheelScrollLines(),
			onHydrateOlderContent: () => this.prependPreviousPrompt(),
			onViewportUnderflow: this.backfillTranscript,
			onEnsureFullContent: () => this.ensureFullTranscriptMounted(),
		});
		this.ui = createInteractiveTuiReference(() => this.renderer);
		this.ui.addInputListener(this.guardWorkingSessionInput);
		this.ui.setClearOnShrink(this.settingsManager.getClearOnShrink());
		this.headerContainer = new Container();
		this.loadedResourcesContainer = new Container();
		this.chatContainer = new ChatContainer();
		this.chatContainer.reflowHeight = () =>
			this.renderer instanceof TuiAltScreen && this.renderer.canDeferScrollback
				? this.renderer.terminal.rows
				: undefined;
		this.documentContainer = new Container();
		this.documentContainer.addChild(this.headerContainer);
		this.documentContainer.addChild(this.loadedResourcesContainer);
		this.documentContainer.addChild(this.chatContainer);
		this.pendingSummaryContainer = new Container();
		this.pendingMessagesContainer = new Container();
		this.statusContainer = new Container();
		this.widgetContainerAbove = new Container();
		this.widgetContainerBelow = new Container();
		this.keybindings = KeybindingsManager.create();
		setKeybindings(this.keybindings);
		const editorPaddingX = this.settingsManager.getEditorPaddingX();
		const autocompleteMaxVisible = this.settingsManager.getAutocompleteMaxVisible();
		this.defaultEditor = new CustomEditor(this.ui, getEditorTheme(), this.keybindings, {
			paddingX: editorPaddingX,
			autocompleteMaxVisible,
			embedWorkingStatus: true,
		});
		this.defaultEditor.unchangedWhileTyping = this.documentContainer;
		this.editor = this.defaultEditor;
		this.editorContainer = new Container();
		this.editorContainer.addChild(this.editor as Component);
		this.footerDataProvider = new FooterDataProvider(this.sessionManager.getCwd());
		this.footer = new FooterComponent(this.session, this.footerDataProvider);
		this.footer.setAutoCompactEnabled(this.session.autoCompactionEnabled);
		this.footerContainer = new Container();
		this.footerContainer.addChild(this.footer);

		// Snapshot the future-start preference; reload/rebind must not change this session's view.
		this.compactView = this.settingsManager.getCompactView();
		this.chatContainer.setCompactView(this.compactView);
		this.hideThinkingBlock = this.settingsManager.getHideThinkingBlock();
		this.outputPad = this.settingsManager.getOutputPad();

		// Register themes from resource loader and initialize
		setRegisteredThemes(this.session.resourceLoader.getThemes().themes);
		this.themeController = new InteractiveThemeController(this.ui, {
			getSettingsManager: () => this.settingsManager,
			showError: (message) => this.showError(message),
			onChanged: () => this.updateEditorBorderColor(),
			initialThemeSetting: options.initialThemeSetting,
		});
		options.managedRestart?.bindInput(() => ({
			busy:
				!this.session.workingSessionReady ||
				this.session.workingSessionGate.busy ||
				this.session.isBashRunning ||
				this.session.isSettling ||
				process.stdin.isPaused() ||
				this.editorContainer.children[0] !== this.editor ||
				this.renderer.hasOverlayEntries,
			pendingInput:
				this.pendingUserInputs.length > 0 ||
				this.compactionQueuedMessages.length > 0 ||
				this.session.hasPendingNextTurnMessages,
		}));
	}

	private getAutocompleteSourceTag(sourceInfo?: SourceInfo): string | undefined {
		// Built-in extension commands are untagged, like built-in commands.
		if (!sourceInfo || sourceInfo.source === "builtin") {
			return undefined;
		}

		const scopePrefix = sourceInfo.scope === "user" ? "u" : sourceInfo.scope === "project" ? "p" : "t";
		const source = sourceInfo.source.trim();

		if (source === "auto" || source === "local" || source === "cli") {
			return scopePrefix;
		}

		if (source.startsWith("npm:")) {
			return `${scopePrefix}:${source}`;
		}

		const gitSource = parseGitUrl(source);
		if (gitSource) {
			const ref = gitSource.ref ? `@${gitSource.ref}` : "";
			return `${scopePrefix}:git:${gitSource.host}/${gitSource.path}${ref}`;
		}

		return scopePrefix;
	}

	private prefixAutocompleteDescription(description: string | undefined, sourceInfo?: SourceInfo): string | undefined {
		const sourceTag = this.getAutocompleteSourceTag(sourceInfo);
		if (!sourceTag) {
			return description;
		}
		return description ? `[${sourceTag}] ${description}` : `[${sourceTag}]`;
	}

	private getBuiltInCommandConflictDiagnostics(extensionRunner: ExtensionRunner): ResourceDiagnostic[] {
		const builtinNames = new Set(BUILTIN_SLASH_COMMANDS.map((command) => command.name));
		return extensionRunner
			.getRegisteredCommands()
			.filter((command) => builtinNames.has(command.name))
			.map((command) => ({
				type: "warning" as const,
				message:
					command.invocationName === command.name
						? `Extension command '/${command.name}' conflicts with built-in interactive command. Skipping in autocomplete.`
						: `Extension command '/${command.name}' conflicts with built-in interactive command. Available as '/${command.invocationName}'.`,
				path: command.sourceInfo.path,
			}));
	}

	private createBaseAutocompleteProvider(): AutocompleteProvider {
		// Define commands for autocomplete
		const slashCommands: SlashCommand[] = BUILTIN_SLASH_COMMANDS.map((command) => ({
			name: command.name,
			description: command.description,
			...(command.argumentHint && { argumentHint: command.argumentHint }),
		}));

		const modelCommand = slashCommands.find((command) => command.name === "model");
		if (modelCommand) {
			modelCommand.getArgumentCompletions = (prefix: string): AutocompleteItem[] | null => {
				const models =
					this.session.scopedModels.length > 0
						? this.session.scopedModels.map((s) => s.model)
						: this.session.modelRuntime.getAvailableSnapshot();

				return createFuzzyAutocompleteItems(
					[...models],
					prefix,
					getModelSearchText,
					(model) => ({
						value: `${model.provider}/${model.id}`,
						label: model.id,
						description: model.label ? `${model.provider} · ${model.label}` : model.provider,
					}),
					getModelSearchPenalty,
				);
			};
		}

		const thinkingCommand = slashCommands.find((command) => command.name === "thinking");
		if (thinkingCommand) {
			thinkingCommand.getArgumentCompletions = (prefix: string): AutocompleteItem[] | null => {
				return createFuzzyAutocompleteItems(
					this.session.getAvailableThinkingLevels(),
					prefix,
					(level) => level,
					(level) => ({
						value: level,
						label: level,
					}),
				);
			};
		}

		const loginCommand = slashCommands.find((command) => command.name === "login");
		if (loginCommand) {
			loginCommand.getArgumentCompletions = (prefix: string): AutocompleteItem[] | null => {
				const providers = getLoginProviderCompletionOptions(this.getLoginProviderOptions());
				return createFuzzyAutocompleteItems(providers, prefix, getLoginProviderSearchText, (provider) => ({
					value: provider.id,
					label: provider.id,
					description: formatLoginProviderCompletionDescription(provider),
				}));
			};
		}

		// Convert prompt templates to SlashCommand format for autocomplete
		const templateCommands: SlashCommand[] = this.session.promptTemplates.map((cmd) => ({
			name: cmd.name,
			description: this.prefixAutocompleteDescription(cmd.description, cmd.sourceInfo),
			...(cmd.argumentHint && { argumentHint: cmd.argumentHint }),
		}));

		// Convert extension commands to SlashCommand format
		const builtinCommandNames = new Set(slashCommands.map((c) => c.name));
		const extensionCommands: SlashCommand[] = this.session.extensionRunner
			.getRegisteredCommands()
			.filter((cmd) => !builtinCommandNames.has(cmd.name))
			.map((cmd) => ({
				name: cmd.invocationName,
				description: this.prefixAutocompleteDescription(cmd.description, cmd.sourceInfo),
				getArgumentCompletions: cmd.getArgumentCompletions,
			}));

		// Build skill commands from session.skills (if enabled)
		this.skillCommands.clear();
		const skillCommandList: SlashCommand[] = [];
		if (this.settingsManager.getEnableSkillCommands()) {
			for (const skill of this.session.resourceLoader.getSkills().skills) {
				const commandName = `skill:${skill.name}`;
				this.skillCommands.set(commandName, skill.filePath);
				skillCommandList.push({
					name: commandName,
					description: this.prefixAutocompleteDescription(skill.description, skill.sourceInfo),
				});
			}
		}

		return new CombinedAutocompleteProvider(
			[...slashCommands, ...templateCommands, ...extensionCommands, ...skillCommandList],
			this.sessionManager.getCwd(),
			this.fdPath,
		);
	}

	private setupAutocompleteProvider(): void {
		let provider = this.createBaseAutocompleteProvider();
		const triggerCharacters: string[] = [];
		for (const wrapProvider of this.autocompleteProviderWrappers) {
			provider = wrapProvider(provider);
			triggerCharacters.push(...(provider.triggerCharacters ?? []));
		}
		if (triggerCharacters.length > 0) {
			provider.triggerCharacters = [...new Set(triggerCharacters)];
		}

		this.autocompleteProvider = provider;
		this.defaultEditor.setAutocompleteProvider(provider);
		if (this.editor !== this.defaultEditor) {
			this.editor.setAutocompleteProvider?.(provider);
		}
	}

	private showStartupNoticesIfNeeded(): void {
		if (this.startupNoticesShown) {
			return;
		}
		this.startupNoticesShown = true;

		if (!this.changelogUpdate && this.extensionChangelogUpdates.length === 0) {
			return;
		}

		if (this.chatContainer.children.length > 0) {
			this.chatContainer.addChild(new Spacer(1));
		}
		this.chatContainer.addChild(new DynamicBorder());
		if (this.changelogUpdate) {
			if (this.settingsManager.getCollapseChangelog()) {
				const condensedText = `Updated to ${this.changelogUpdate.label}. Use ${theme.bold("/changelog")} to view full changelog.`;
				this.chatContainer.addChild(new Text(condensedText, 1, 0));
			} else {
				this.chatContainer.addChild(new ThemedText(() => theme.bold(theme.fg("accent", "What's New")), 1, 0));
				this.chatContainer.addChild(new Spacer(1));
				this.chatContainer.addChild(this.createChangelogMarkdown(this.changelogUpdate.markdown.trim(), 1, 0));
				this.chatContainer.addChild(new Spacer(1));
			}
		}
		if (this.extensionChangelogUpdates.length > 0) {
			if (this.changelogUpdate) {
				this.chatContainer.addChild(new Spacer(1));
			}
			if (this.settingsManager.getCollapseChangelog()) {
				const condensedText = this.extensionChangelogUpdates
					.map((update) => `Updated ${update.name} to v${update.version}.`)
					.join("\n");
				this.chatContainer.addChild(new Text(condensedText, 1, 0));
			} else {
				this.chatContainer.addChild(
					new ThemedText(() => theme.bold(theme.fg("accent", "Extension Updates")), 1, 0),
				);
				this.chatContainer.addChild(new Spacer(1));
				const markdown = this.extensionChangelogUpdates.map((update) => update.markdown).join("\n\n");
				this.chatContainer.addChild(this.createChangelogMarkdown(markdown, 1, 0));
				this.chatContainer.addChild(new Spacer(1));
			}
		}
		this.chatContainer.addChild(new DynamicBorder());
	}

	private mountInteractiveTui(tui: TuiMainScreen | TuiAltScreen, components: readonly Component[]): void {
		for (const component of components) tui.addChild(component);
		if (TuiLayouts.isViewportTUI(tui)) {
			if (!this.fullscreenLayoutRoot) throw new Error("Fullscreen layout is not initialized");
			tui.setLayoutRoot(this.fullscreenLayoutRoot);
			tui.addInputListener((data) => {
				if (!this.keybindings.matches(data, "app.message.reply") || isKeyRelease(data)) return;
				if (this.replyToSelection()) return { consume: true };
			});
		}
	}

	private async stopInteractiveTui(fullscreenExitOutput: FullscreenExitOutput): Promise<void> {
		const fullscreen = this.renderer;
		if (fullscreen instanceof TuiAltScreen && fullscreenExitOutput === "transcript") {
			this.ensureFullTranscriptMounted(false);
			await fullscreen.flushDeferredImages(undefined, { transcriptExit: true });
			while (fullscreen.hasOverlayEntries) fullscreen.hideOverlay();
			this.switchTuiMode("regular", false, false);
			if (this.renderer instanceof TuiMainScreen) await this.renderer.renderFinalTranscript();
		}
		this.ui.stop({ preserveScreen: this.renderer.mode === "fullscreen" });
	}

	private switchTuiMode(mode: TuiMode, restoreProgress = true, startRenderer = true): boolean {
		const previousUi = this.renderer;
		if (mode === previousUi.mode) return true;
		if (previousUi.hasOverlayEntries) return false;
		if (startRenderer && mode === "regular" && TuiLayouts.isViewportTUI(previousUi)) {
			void previousUi.flushDeferredImages(this.chatContainer);
		}

		const components = [...previousUi.children];
		const focus = previousUi.getFocusedComponent();
		const terminal = previousUi.terminal;
		const previousWidth = previousUi instanceof TuiAltScreen ? previousUi.lastRenderWidth : undefined;
		const showHardwareCursor = previousUi.getShowHardwareCursor();
		const clearOnShrink = previousUi.getClearOnShrink();
		const onDebug = previousUi.onDebug;
		if (previousUi instanceof TuiMainScreen) saveMainScreen(this.ui, previousUi);

		this.unsubscribeImageReady?.();
		this.unsubscribeImageReady = undefined;
		this.unsubscribeCapabilitiesChange?.();
		this.unsubscribeCapabilitiesChange = undefined;
		previousUi.stop({ preserveScreen: true });
		previousUi.setFocus(null);
		previousUi.clear();
		if (TuiLayouts.isViewportTUI(previousUi)) previousUi.setLayoutRoot(undefined);

		const nextUi = createInteractiveTui({
			tuiMode: mode,
			showHardwareCursor,
			logDirectory: getAgentDir(),
			terminal,
			scrollToEndIndicatorChrome: () => this.widgetContainerAbove,
			onRightClickPaste: this.onRightClickPaste,
			fullscreenCopyOnSelect: this.settingsManager.getFullscreenCopyOnSelect(),
			fullscreenWheelScrollLines: this.settingsManager.getFullscreenWheelScrollLines(),
			onHydrateOlderContent: () => this.prependPreviousPrompt(),
			onViewportUnderflow: this.backfillTranscript,
			onEnsureFullContent: () => this.ensureFullTranscriptMounted(),
		});
		nextUi.setClearOnShrink(clearOnShrink);
		nextUi.onDebug = onDebug;
		nextUi.setSuspendSignalHandler(() => this.handleCtrlZ());
		if (nextUi instanceof TuiMainScreen) restoreMainScreen(this.ui, nextUi);
		this.renderer = nextUi;
		nextUi.addInputListener(this.guardWorkingSessionInput);
		this.mountInteractiveTui(nextUi, components);
		this.updatePendingMessagesDisplay();
		// Regular mode mounted the entire branch. Keep live components and release only offscreen history.
		if (nextUi instanceof TuiAltScreen) nextUi.scheduleScrollbackTrim(this.trimTranscriptForCompaction);
		if (startRenderer || previousWidth !== Math.max(1, terminal.columns)) nextUi.invalidate();
		nextUi.setFocus(focus);
		// The regular renderer used only for exit output is not a resumable mode change.
		if (!startRenderer) return true;
		this.options.tuiMode = mode;
		nextUi.start();
		this.ensureImageEncoders();
		this.themeController.rebindTui();
		this.rebindExtensionTerminalInputListeners();
		if (
			restoreProgress &&
			this.settingsManager.getShowTerminalProgress() &&
			(this.session.isStreaming || this.session.isCompacting)
		) {
			terminal.setProgress(true);
		}
		return true;
	}

	async init(): Promise<void> {
		if (this.isInitialized) return;

		this.registerSignalHandlers();

		// Load changelogs (only show new entries, skip for resumed sessions)
		this.changelogUpdate = this.getChangelogForDisplay();
		this.extensionChangelogUpdates = this.getExtensionChangelogUpdates();

		// Fullscreen renders on the alternate screen, so text printed to stdout here would stay in the shell
		// after exit. Fullscreen shows the notice in the header instead (#11508).
		if (this.renderer.mode !== "fullscreen") {
			const modelScopeNotice = this.getModelScopeNotice();
			if (modelScopeNotice) console.log(modelScopeNotice);
		}

		// Keep one component tree and remount it when changing renderers.
		this.renderWidgets(); // Initialize with default spacer
		const viewport = createChatViewport({
			document: this.documentContainer,
			pendingSummary: this.pendingSummaryContainer,
			pendingMessages: this.pendingMessagesContainer,
			status: this.statusContainer,
			widgetsAbove: this.widgetContainerAbove,
			editor: this.editorContainer,
			widgetsBelow: this.widgetContainerBelow,
			footer: this.footerContainer,
			scrollbar: this.settingsManager.getFullscreenScrollbar(),
			scrollbarTrackStyle: (text) => theme.fg("scrollbarTrack", text),
			scrollbarThumbStyle: (text) => theme.fg("scrollbarThumb", text),
			onBeforeScrollUp: (targetScrollTop, scrollView) =>
				this.handleTranscriptBeforeScrollUp(targetScrollTop, scrollView),
			onBeforeScrollToStart: () => this.ensureFullTranscriptMounted(),
		});
		this.transcriptScrollView = viewport.transcript;
		this.chatContainer.onActivityExpand = () => viewport.transcript.holdPosition();
		this.fullscreenLayoutRoot = viewport.root;
		this.mountInteractiveTui(this.renderer, [
			this.documentContainer,
			this.pendingMessagesContainer,
			this.statusContainer,
			this.widgetContainerAbove,
			this.editorContainer,
			this.widgetContainerBelow,
			this.footerContainer,
		]);
		// Accept text while startup completes, but only enable interrupt, exit, and submission feedback.
		this.defaultEditor.onAction("app.clear", () => this.handleCtrlC());
		this.defaultEditor.onCtrlD = () => this.handleCtrlD();
		this.defaultEditor.onSubmit = (text) => this.handleStartupSubmit(text);
		this.ui.setFocus(this.editor);

		// An external SIGTSTP (kill -TSTP) restores the terminal like Ctrl+Z (#12272).
		this.ui.setSuspendSignalHandler(() => this.handleCtrlZ());
		// Before extensions initialize: a session_start dialog may be open when the theme file changes, and cached
		// output (such as Box backgrounds) only follows a theme change through invalidate().
		onThemeChange(() => {
			this.ui.invalidate();
			this.updateEditorBorderColor();
			this.ui.requestRender();
		});
		// Start the UI before initializing extensions so session_start handlers can use interactive dialogs
		this.ui.start();
		this.isInitialized = true;
		this.programStatus.report();
		this.programResume?.report();
		this.ensureImageEncoders();

		this.themeController.applyFromSettings();
		// The header and startup notices bake theme colors into their text, so build them once the terminal
		// reported its colors. This ends at the terminal's DA1 reply, or after 100 ms if it answers nothing.
		await this.themeController.waitForTerminalColors();

		// Add header with keybindings from config (unless silenced)
		if (this.shouldShowStartupHeader()) {
			const showDetails = this.shouldShowStartupDetails();
			// Built on demand so the header follows theme changes. The logo's first line carries the version,
			// its second line the first line of key hints. Terminals that cannot render the logo get a
			// "Pi vX" line instead, with the key hints below it.
			const showLogo = supportsPiLogo();
			const withLogo = (hints: string) => {
				if (!showLogo) return `${piWordmark()} ${theme.fg("dim", `v${this.version}`)}\n${hints}`;
				const [top, bottom] = piLogoLines();
				return `${top} ${theme.fg("dim", `v${this.version}`)}\n${bottom} ${hints}`;
			};

			// Build startup instructions using keybinding hint helpers
			const hint = (keybinding: AppKeybinding, description: string) => keyHint(keybinding, description);

			const expandedInstructions = () =>
				[
					hint("app.interrupt", "to interrupt"),
					hint("app.clear", "to clear"),
					rawKeyHint(`${keyText("app.clear")} twice`, "to exit"),
					hint("app.exit", "to exit (empty)"),
					hint("app.suspend", "to suspend"),
					keyHint("tui.editor.deleteToLineEnd", "to delete to end"),
					hint("app.thinking.cycle", "to cycle thinking level"),
					rawKeyHint(
						`${keyText("app.model.cycleForward")}/${keyText("app.model.cycleBackward")}`,
						"to cycle models",
					),
					hint("app.model.select", "to select model"),
					hint("app.tools.expand", "to expand tools"),
					hint("app.thinking.toggle", "to expand thinking"),
					hint("app.editor.external", "for external editor"),
					rawKeyHint("/", "for commands"),
					rawKeyHint("!", "to run bash"),
					rawKeyHint("!!", "to run bash (no context)"),
					hint("app.message.followUp", "to queue follow-up"),
					hint("app.message.dequeue", "to edit queued prompts"),
					hint("app.clipboard.pasteImage", "to paste files on macOS, images, or text"),
					rawKeyHint("drop files", "to attach"),
				].join("\n");
			const compactInstructions = () =>
				[
					hint("app.interrupt", "interrupt"),
					rawKeyHint(`${keyText("app.clear")}/${keyText("app.exit")}`, "clear/exit"),
					rawKeyHint("/", "commands"),
					rawKeyHint("!", "bash"),
					hint("app.tools.expand", "more"),
				].join(theme.fg("muted", " · "));
			const compactOnboarding = () =>
				theme.fg(
					"dim",
					`Press ${keyText("app.tools.expand")} to show full startup help${showDetails ? " and loaded resources" : ""}.`,
				);
			const onboarding = () =>
				theme.fg("dim", `Pi can explain its own features and look up its docs. Ask it how to use or extend Pi.`);
			const header = new BuiltInHeader(
				() => `${withLogo(compactInstructions())}\n${compactOnboarding()}\n\n${onboarding()}`,
				() => `${withLogo(expandedInstructions())}\n\n${onboarding()}`,
				this.getStartupExpansionState(),
				1,
				0,
			);
			if (showLogo) header.onLogoClick = (column, row) => playPiLogo3d(this.renderer, column, row);
			this.builtInHeader = header;

			// Setup UI layout
			this.headerContainer.addChild(new Spacer(1));
			this.headerContainer.addChild(this.builtInHeader);
			this.headerContainer.addChild(new Spacer(1));
		} else {
			// Minimal header when silenced
			this.builtInHeader = new Text("", 0, 0);
			this.headerContainer.addChild(this.builtInHeader);
		}
		if (this.renderer.mode === "fullscreen") this.showFullscreenModelScopeNotice();
		this.ui.requestRender();

		// Ensure fd and rg are available after mounting the TUI (downloads if missing, adds to PATH via getBinDir)
		// so slow downloads do not make startup appear frozen.
		// Both are needed: fd for autocomplete, rg for grep tool and bash commands.
		this.options.restartStartup?.("checking for fd and rg");
		const [fdPath] = await Promise.all([
			ensureTool("fd", (status) => this.showManagedToolStatus(status)),
			ensureTool("rg", (status) => this.showManagedToolStatus(status)),
			this.session.modelRuntime.waitForStartup(),
		]);
		this.fdPath = fdPath;

		// Enable the remaining input handlers only after managed-tool setup completes.
		this.setupKeyHandlers();
		this.setupEditorSubmitHandler();
		this.ui.requestRender();

		// Subscribe before rebindCurrentSession so any async session_start widget that triggers
		// on-demand highlight.js grammar loading invalidates and re-renders cleanly.
		this.unsubscribeHighlightLanguages?.();
		this.unsubscribeHighlightLanguages = onHighlightLanguagesLoaded(() => {
			this.ui.invalidate();
			if (this.isInitialized) this.ui.requestRender();
		});

		// Initialize extensions first so resources are shown before messages
		this.options.restartStartup?.("starting extensions and discovering resources");
		// Startup excludes other commands but cannot hold up the retirement of an unready worker.
		const gate = this.session.workingSessionGate;
		const startup = gate.lifecycle.acquire();
		if (!startup) return;
		try {
			await gate.run(() => this.rebindCurrentSession());
		} finally {
			startup.release();
		}
		if (this.isShuttingDown) return;

		// Render initial messages AFTER showing loaded resources
		this.options.restartStartup?.("rendering the transcript");
		this.renderInitialMessages(true);

		// Set up git branch watcher (uses provider instead of footer)
		this.footerDataProvider.onBranchChange(() => {
			this.ui.requestRender();
		});

		// Flush the completed startup state immediately; extra syntax grammars load on demand.
		this.ui.renderNow();
		// The Pi to Radius morph plays once. It needs fullscreen mode, so other modes leave it for a later start.
		if (RADIUS_INTRO_ENABLED && !this.settingsManager.getRadiusIntroShown() && this.playRadius()) {
			this.settingsManager.setRadiusIntroShown();
		}
	}

	/**
	 * Update terminal title with session name and cwd.
	 */
	private updateTerminalTitle(): void {
		const cwdBasename = path.basename(this.sessionManager.getCwd());
		const sessionName = this.sessionManager.getSessionName();
		if (sessionName) {
			this.ui.terminal.setTitle(`${APP_TITLE} - ${sessionName} - ${cwdBasename}`);
		} else {
			this.ui.terminal.setTitle(`${APP_TITLE} - ${cwdBasename}`);
		}
	}

	/**
	 * Run the interactive mode. This is the main entry point.
	 * Initializes the UI, shows warnings, processes initial messages, and starts the interactive loop.
	 */
	async run(): Promise<void> {
		await this.init();
		if (this.isShuttingDown) return;
		await this.options?.managedRestart?.ready();

		if (!isOfflineModeEnabled("nonempty")) {
			const controller = new AbortController();
			const timeout = setTimeout(() => controller.abort(), 15_000);
			void refreshModelCatalogs(this.session.modelRuntime, controller.signal)
				.then(() => this.updateAvailableProviderCount())
				.catch(() => {})
				.finally(() => clearTimeout(timeout));
		}

		// Start version check asynchronously
		checkForNewPiVersion(this.version).then((newRelease) => {
			if (this.isShuttingDown || !this.isInitialized) return;
			if (newRelease) {
				this.showNewVersionNotification(newRelease);
			}
		});

		// Defer package update checks by one event-loop turn so initial startup paint and input
		// readiness settle before spawning git/npm update subprocesses.
		this.packageUpdateCheckImmediate = setImmediate(() => {
			this.packageUpdateCheckImmediate = undefined;
			if (this.isShuttingDown || !this.isInitialized) return;
			this.checkForPackageUpdates()
				.then((updates) => {
					if (updates.length > 0) {
						this.showPackageUpdateNotification(updates);
					}
				})
				.finally(() => {
					// On Windows, npm can overwrite the shared console title while checking
					// extension package versions. Restore Pi's title after the startup check.
					if (process.platform === "win32" && this.isInitialized) {
						this.updateTerminalTitle();
					}
				});
		});
		this.packageUpdateCheckImmediate.unref();

		// Check tmux keyboard setup asynchronously
		this.checkTmuxKeyboardSetup().then((warning) => {
			if (this.isShuttingDown || !this.isInitialized) return;
			if (warning) {
				this.showWarning(warning);
			}
		});

		// Show startup warnings
		const {
			migratedProviders,
			startupDiagnostics,
			modelFallbackMessage,
			initialMessage,
			initialImages,
			initialAttachments,
			initialMessages,
		} = this.options;

		this.showRuntimeDiagnostics(startupDiagnostics ?? []);

		const keybindingsError = this.keybindings.getLoadError();
		if (keybindingsError) {
			this.showWarning(keybindingsError);
		}

		if (migratedProviders && migratedProviders.length > 0) {
			this.showWarning(`Migrated credentials to auth.json: ${migratedProviders.join(", ")}`);
		}

		if (modelFallbackMessage) {
			this.showWarning(modelFallbackMessage);
		}

		const crash = takeUnnotifiedCrash();
		if (crash) {
			const when = new Date(crash.timestamp).toLocaleString();
			this.showWarning(
				crash.kind === "terminal_lost"
					? `${APP_NAME} exited on ${when} because its terminal went away (${crash.message}). Use /resume to continue that session.`
					: `${APP_NAME} crashed on ${when} (${crash.message}). Run /bug to report it; the crash details are attached automatically.`,
			);
		}

		void this.maybeWarnAboutAnthropicSubscriptionAuth();
		void this.maybeShowEmptySessionResumeHint();

		const startupOrigin = this.options?.initialOrigin ?? UNKNOWN_ORIGIN;
		// Process initial messages
		if (!this.pendingUserInputs) {
			this.pendingUserInputs = [
				...(initialMessage !== undefined ? [{ text: initialMessage, origin: startupOrigin }] : []),
				...(initialMessages ?? []).map((text) => ({ text, origin: startupOrigin })),
			];
		}
		let pendingInitialMedia = initialAttachments ?? initialImages;
		let remainingStartupInputs = (initialMessage !== undefined ? 1 : 0) + (initialMessages?.length ?? 0);
		while (remainingStartupInputs > 0 && this.pendingUserInputs.length > 0) {
			while (this.session.workingSessionGate.reserved) {
				await this.session.workingSessionGate.waitForRelease();
			}
			const message = this.pendingUserInputs.shift()!;
			remainingStartupInputs--;
			const media = pendingInitialMedia;
			pendingInitialMedia = undefined;
			try {
				await this.submitUserInput(message, media, startupOrigin);
			} catch (error: unknown) {
				const errorMessage = error instanceof Error ? error.message : "Unknown error occurred";
				this.showError(errorMessage);
			}
		}

		this.options?.managedRestart?.start();

		// Main interactive loop
		while (true) {
			const userInput = await this.getUserInput("prompt");
			try {
				while (this.session.workingSessionGate.reserved) {
					await this.session.workingSessionGate.waitForRelease();
				}
				await this.submitUserInput(userInput);
			} catch (error: unknown) {
				const errorMessage = error instanceof Error ? error.message : "Unknown error occurred";
				this.showError(errorMessage);
			}
		}
	}

	private submitUserInput(
		input: UserInput,
		initialMedia?: MediaContent[],
		defaultOrigin: MessageOrigin = UNKNOWN_ORIGIN,
	): Promise<void> {
		const text = typeof input === "string" ? input : input.text;
		const media = (typeof input === "string" ? undefined : (input.attachments ?? input.images)) ?? initialMedia;
		const origin = (typeof input === "string" ? undefined : input.origin) ?? defaultOrigin;
		return this.session.prompt(text, {
			...(media ? promptAttachments(media) : {}),
			origin,
		});
	}

	private async checkForPackageUpdates(): Promise<string[]> {
		if (isOfflineModeEnabled("nonempty")) {
			return [];
		}

		try {
			const packageManager = new DefaultPackageManager({
				cwd: this.sessionManager.getCwd(),
				agentDir: getAgentDir(),
				settingsManager: this.settingsManager,
			});
			const updates = await packageManager.checkForAvailableUpdates();
			return updates.map((update) => update.displayName);
		} catch {
			return [];
		}
	}

	private async checkTmuxKeyboardSetup(): Promise<string | undefined> {
		if (!process.env.TMUX) return undefined;

		const runTmuxShow = (option: string): Promise<string | undefined> => {
			return new Promise((resolve) => {
				const proc = spawn("tmux", ["show", "-gv", option], {
					stdio: ["ignore", "pipe", "ignore"],
				});
				let stdout = "";
				const timer = setTimeout(() => {
					proc.kill();
					resolve(undefined);
				}, 2000);
				timer.unref?.();

				proc.stdout?.on("data", (data) => {
					stdout += data.toString();
				});
				proc.on("error", () => {
					clearTimeout(timer);
					resolve(undefined);
				});
				proc.on("close", (code) => {
					clearTimeout(timer);
					resolve(code === 0 ? stdout.trim() : undefined);
				});
			});
		};

		const [extendedKeys, extendedKeysFormat] = await Promise.all([
			runTmuxShow("extended-keys"),
			runTmuxShow("extended-keys-format"),
		]);

		// If we couldn't query tmux (timeout, sandbox, etc.), don't warn
		if (extendedKeys === undefined) return undefined;

		if (extendedKeys !== "on" && extendedKeys !== "always") {
			return "tmux extended-keys is off. Modified Enter keys may not work. Add `set -g extended-keys on` to ~/.tmux.conf and restart tmux.";
		}

		if (extendedKeysFormat === "xterm") {
			return "tmux extended-keys-format is xterm. Pi works best with csi-u. Add `set -g extended-keys-format csi-u` to ~/.tmux.conf and restart tmux.";
		}

		return undefined;
	}

	/**
	 * Get changelog entries to display on startup.
	 * Only shows entries new since the last seen version and the last seen fork build, skips for resumed sessions.
	 */
	private getChangelogForDisplay(): ChangelogUpdate | undefined {
		// Skip changelog for resumed/continued sessions (already have messages)
		if (this.session.state.messages.length > 0) {
			return undefined;
		}

		const lastVersion = this.settingsManager.getLastChangelogVersion();
		const changelogPath = getChangelogPath();

		// A fork update keeps the package version, so the installed commit tells when its entries are due.
		const forkCommit = getForkRelease()?.commit;
		const isNewForkBuild =
			forkCommit !== undefined && forkCommit !== this.settingsManager.getLastChangelogForkCommit();
		if (isNewForkBuild) {
			this.settingsManager.setLastChangelogForkCommit(forkCommit);
		}

		if (!lastVersion) {
			// Fresh install - record the version, don't show changelog
			this.settingsManager.setLastChangelogVersion(VERSION);
			return undefined;
		}

		const sections: string[] = [];
		// The condensed notice names the newest release shown, or the fork build when only that changed.
		let label = "a new fork build";
		const forkChangelog = isNewForkBuild ? getForkChangelog(changelogPath, forkCommit) : undefined;
		if (forkChangelog) {
			sections.push(forkChangelog);
		}

		const newEntries = getNewEntries(parseChangelog(changelogPath), lastVersion);
		if (!newEntries) {
			// Unreadable saved version: show no release notes and record the current one so later updates compare again
			this.settingsManager.setLastChangelogVersion(VERSION);
		} else if (newEntries.length > 0) {
			this.settingsManager.setLastChangelogVersion(VERSION);
			label = `v${entryVersion(newEntries[0])}`;
			sections.push(...newEntries.map((e) => normalizeChangelogLinks(e.content, e)));
		}

		return sections.length > 0 ? { label, markdown: sections.join("\n\n") } : undefined;
	}

	private getExtensionChangelogUpdates(): ExtensionChangelogUpdate[] {
		// Skip changelog for resumed/continued sessions (already have messages)
		if (this.session.state.messages.length > 0) {
			return [];
		}

		const seenKeys = new Set<string>();
		const updates: ExtensionChangelogUpdate[] = [];
		for (const { sourceInfo } of this.session.resourceLoader.getExtensions().extensions) {
			if (sourceInfo.origin !== "package" || !sourceInfo.baseDir || !sourceInfo.changelogPath) {
				continue;
			}

			const key = getSourcePackageKey(sourceInfo);
			if (seenKeys.has(key)) {
				continue;
			}
			seenKeys.add(key);

			const pkg = this.readPackageJson(sourceInfo.baseDir);
			if (!pkg?.version) {
				continue;
			}

			const lastVersion = this.settingsManager.getExtensionChangelogVersion(key);
			if (!lastVersion) {
				// Fresh install - record the version, don't show changelog
				this.settingsManager.setExtensionChangelogVersion(key, pkg.version);
				continue;
			}

			const newEntries = getNewEntries(parseChangelog(sourceInfo.changelogPath), lastVersion);
			if (!newEntries) {
				// Unreadable saved version: show nothing and record the current one so later updates compare again
				this.settingsManager.setExtensionChangelogVersion(key, pkg.version);
				continue;
			}
			if (newEntries.length > 0) {
				this.settingsManager.setExtensionChangelogVersion(key, pkg.version);
				const name = pkg.name || sourceInfo.source;
				// Prefix each "## [x.y.z]" heading with the package name so entries render like Pi's own.
				const markdown = newEntries
					.map((entry) => entry.content.replace(/^##\s+/, `## ${name} `))
					.join("\n\n")
					.trim();
				updates.push({ name, version: pkg.version, markdown });
			}
		}

		return updates;
	}

	private readPackageJson(packageRoot: string): { name?: string; version?: string } | undefined {
		try {
			const pkg = JSON.parse(stripBom(fs.readFileSync(path.join(packageRoot, "package.json"), "utf-8"))) as {
				name?: unknown;
				version?: unknown;
			};
			return {
				name: typeof pkg.name === "string" ? pkg.name : undefined,
				version: typeof pkg.version === "string" ? pkg.version : undefined,
			};
		} catch {
			return undefined;
		}
	}

	private getMarkdownThemeWithSettings(): MarkdownTheme {
		return {
			...getMarkdownTheme(),
			codeBlockIndent: this.settingsManager.getCodeBlockIndent(),
			resolveLink: (href) => resolveLinkUrl(href, this.sessionManager.getCwd()),
			showLinkUrls: this.settingsManager.getShowLinkUrls(),
		};
	}

	// =========================================================================
	// Extension System
	// =========================================================================

	private formatDisplayPath(p: string): string {
		return shortenHomePath(p);
	}

	private formatExtensionDisplayPath(path: string): string {
		let result = this.formatDisplayPath(path);
		result = result.replace(/\/index\.ts$/, "").replace(/\/index\.js$/, "");
		return result;
	}

	private formatContextPath(p: string): string {
		const cwd = path.resolve(this.sessionManager.getCwd());
		const absolutePath = path.isAbsolute(p) ? path.resolve(p) : path.resolve(cwd, p);
		const relativePath = getCwdRelativePath(absolutePath, cwd);
		if (relativePath !== undefined) {
			return relativePath;
		}

		return this.formatDisplayPath(absolutePath);
	}

	private getStartupExpansionState(): boolean {
		return this.options.verbose || this.toolOutputExpanded;
	}

	/** Startup header (logo, version, key hints). Hidden only by quietStartup: true. */
	private shouldShowStartupHeader(): boolean {
		return this.options.verbose === true || this.settingsManager.getQuietStartup() !== true;
	}

	/** Startup details (model scope, loaded resources). Hidden by quietStartup: true or "header". */
	private getModelScopeNotice(): string | undefined {
		if (this.session.scopedModels.length === 0 || !this.shouldShowStartupDetails()) return undefined;
		const modelList = this.session.scopedModels
			.map((sm) => {
				const thinkingStr = sm.thinkingLevel ? `:${sm.thinkingLevel}` : "";
				return `${sm.model.id}${thinkingStr}`;
			})
			.join(", ");
		const cycleKeys = this.keybindings.getKeys("app.model.cycleForward");
		const cycleHint =
			cycleKeys.length > 0
				? theme.fg("muted", ` (${formatKeyText(cycleKeys.join("/"), { capitalize: true })} to cycle)`)
				: "";
		return theme.fg("dim", `Model scope: ${modelList}${cycleHint}`);
	}

	private showFullscreenModelScopeNotice(): void {
		if (!this.getModelScopeNotice()) return;
		this.headerContainer.addChild(new ThemedText(() => this.getModelScopeNotice() ?? "", 1, 0));
		this.headerContainer.addChild(new Spacer(1));
	}

	private shouldShowStartupDetails(): boolean {
		return this.options.verbose === true || this.settingsManager.getQuietStartup() === false;
	}

	/**
	 * Get a short path relative to the package root for display.
	 */
	private getShortPath(fullPath: string, sourceInfo?: SourceInfo): string {
		const normalizedFullPath = fullPath.replace(/\\/g, "/");
		const baseDir = sourceInfo?.baseDir;
		if (baseDir && this.isPackageSource(sourceInfo)) {
			const normalizedBaseDir = baseDir.replace(/\\/g, "/");
			const npmRootMatch = normalizedBaseDir.match(/^(.*\/node_modules)\/(@?[^/]+(?:\/[^/]+)?)$/);
			// If fullPath is under the same node_modules root as baseDir, preserve that relative topology.
			if (npmRootMatch?.[1] && normalizedFullPath.startsWith(`${npmRootMatch[1]}/`)) {
				return path.posix.relative(normalizedBaseDir, normalizedFullPath);
			}

			const relativePath = path.relative(path.resolve(baseDir), path.resolve(fullPath));
			if (
				relativePath &&
				relativePath !== "." &&
				!relativePath.startsWith("..") &&
				!relativePath.startsWith(`..${path.sep}`) &&
				!path.isAbsolute(relativePath)
			) {
				return relativePath.replace(/\\/g, "/");
			}
		}

		const source = sourceInfo?.source ?? "";
		const npmMatch = normalizedFullPath.match(/node_modules\/(@?[^/]+(?:\/[^/]+)?)\/(.*)/);
		if (npmMatch && source.startsWith("npm:")) {
			return npmMatch[2];
		}

		const gitMatch = normalizedFullPath.match(/git\/[^/]+\/[^/]+\/(.*)/);
		if (gitMatch && source.startsWith("git:")) {
			return gitMatch[1];
		}

		return this.formatDisplayPath(fullPath);
	}

	private getCompactPathLabel(resourcePath: string, sourceInfo?: SourceInfo): string {
		const shortPath = this.getShortPath(resourcePath, sourceInfo);
		const normalizedPath = shortPath.replace(/\\/g, "/");
		const segments = normalizedPath.split("/").filter((segment) => segment.length > 0 && segment !== "~");
		if (segments.length > 0) {
			return segments[segments.length - 1]!;
		}
		return shortPath;
	}

	private getCompactPackageSourceLabel(sourceInfo?: SourceInfo): string {
		const source = sourceInfo?.source ?? "";
		if (source.startsWith("npm:")) {
			return source.slice("npm:".length) || source;
		}

		const gitSource = parseGitUrl(source);
		if (gitSource) {
			return gitSource.path || source;
		}

		return source;
	}

	private getCompactExtensionLabel(resourcePath: string, sourceInfo?: SourceInfo): string {
		if (!this.isPackageSource(sourceInfo)) {
			return this.getCompactPathLabel(resourcePath, sourceInfo);
		}

		const sourceLabel = this.getCompactPackageSourceLabel(sourceInfo);
		if (!sourceLabel) {
			return this.getCompactPathLabel(resourcePath, sourceInfo);
		}

		const shortPath = this.getShortPath(resourcePath, sourceInfo).replace(/\\/g, "/");
		const packagePath = shortPath.startsWith("extensions/") ? shortPath.slice("extensions/".length) : shortPath;
		const parsedPath = path.posix.parse(packagePath);

		if (parsedPath.name === "index") {
			return !parsedPath.dir || parsedPath.dir === "." ? sourceLabel : `${sourceLabel}:${parsedPath.dir}`;
		}

		return `${sourceLabel}:${packagePath}`;
	}

	private getCompactDisplayPathSegments(resourcePath: string): string[] {
		return this.formatDisplayPath(resourcePath)
			.replace(/\\/g, "/")
			.split("/")
			.filter((segment) => segment.length > 0 && segment !== "~");
	}

	private getCompactNonPackageExtensionLabel(
		resourcePath: string,
		index: number,
		allPaths: Array<{ path: string; segments: string[] }>,
	): string {
		const segments = allPaths[index]?.segments;
		if (!segments || segments.length === 0) {
			return this.getCompactPathLabel(resourcePath);
		}

		for (let segmentCount = 1; segmentCount <= segments.length; segmentCount += 1) {
			const candidate = segments.slice(-segmentCount).join("/");
			const isUnique = allPaths.every((item, itemIndex) => {
				if (itemIndex === index) {
					return true;
				}
				return item.segments.slice(-segmentCount).join("/") !== candidate;
			});

			if (isUnique) {
				return candidate;
			}
		}

		return segments.join("/");
	}

	private getCompactExtensionLabels(extensions: Array<{ path: string; sourceInfo?: SourceInfo }>): string[] {
		const nonPackageExtensions = extensions
			.map((extension) => {
				const segments = this.getCompactDisplayPathSegments(extension.path);
				const lastSegment = segments[segments.length - 1];
				if (segments.length > 1 && (lastSegment === "index.ts" || lastSegment === "index.js")) {
					segments.pop();
				}
				return {
					path: extension.path,
					sourceInfo: extension.sourceInfo,
					segments,
				};
			})
			.filter((extension) => !this.isPackageSource(extension.sourceInfo));

		return extensions.map((extension) => {
			if (this.isPackageSource(extension.sourceInfo)) {
				return this.getCompactExtensionLabel(extension.path, extension.sourceInfo);
			}

			const nonPackageIndex = nonPackageExtensions.findIndex((item) => item.path === extension.path);
			if (nonPackageIndex === -1) {
				return this.getCompactPathLabel(extension.path, extension.sourceInfo);
			}

			return this.getCompactNonPackageExtensionLabel(extension.path, nonPackageIndex, nonPackageExtensions);
		});
	}

	private getDisplaySourceInfo(sourceInfo?: SourceInfo): {
		label: string;
		scopeLabel?: string;
		color: "accent" | "muted";
	} {
		const source = sourceInfo?.source ?? "local";
		const scope = sourceInfo?.scope ?? "project";
		if (source === "local") {
			if (scope === "user") {
				return { label: "user", color: "muted" };
			}
			if (scope === "project") {
				return { label: "project", color: "muted" };
			}
			if (scope === "temporary") {
				return { label: "path", scopeLabel: "temp", color: "muted" };
			}
			return { label: "path", color: "muted" };
		}

		if (source === "cli") {
			return { label: "path", scopeLabel: scope === "temporary" ? "temp" : undefined, color: "muted" };
		}

		const scopeLabel =
			scope === "user" ? "user" : scope === "project" ? "project" : scope === "temporary" ? "temp" : undefined;
		return { label: source, scopeLabel, color: "accent" };
	}

	private getScopeGroup(sourceInfo?: SourceInfo): "user" | "project" | "path" {
		const source = sourceInfo?.source ?? "local";
		const scope = sourceInfo?.scope ?? "project";
		if (source === "cli" || scope === "temporary") return "path";
		if (scope === "user") return "user";
		if (scope === "project") return "project";
		return "path";
	}

	private isPackageSource(sourceInfo?: SourceInfo): boolean {
		const source = sourceInfo?.source ?? "";
		return source.startsWith("npm:") || source.startsWith("git:");
	}

	private buildScopeGroups(items: Array<{ path: string; sourceInfo?: SourceInfo }>): Array<{
		scope: "user" | "project" | "path";
		paths: Array<{ path: string; sourceInfo?: SourceInfo }>;
		packages: Map<string, Array<{ path: string; sourceInfo?: SourceInfo }>>;
	}> {
		const groups: Record<
			"user" | "project" | "path",
			{
				scope: "user" | "project" | "path";
				paths: Array<{ path: string; sourceInfo?: SourceInfo }>;
				packages: Map<string, Array<{ path: string; sourceInfo?: SourceInfo }>>;
			}
		> = {
			user: { scope: "user", paths: [], packages: new Map() },
			project: { scope: "project", paths: [], packages: new Map() },
			path: { scope: "path", paths: [], packages: new Map() },
		};

		for (const item of items) {
			const groupKey = this.getScopeGroup(item.sourceInfo);
			const group = groups[groupKey];
			const source = item.sourceInfo?.source ?? "local";

			if (this.isPackageSource(item.sourceInfo)) {
				const list = group.packages.get(source) ?? [];
				list.push(item);
				group.packages.set(source, list);
			} else {
				group.paths.push(item);
			}
		}

		return [groups.project, groups.user, groups.path].filter(
			(group) => group.paths.length > 0 || group.packages.size > 0,
		);
	}

	private formatScopeGroups(
		groups: Array<{
			scope: "user" | "project" | "path";
			paths: Array<{ path: string; sourceInfo?: SourceInfo }>;
			packages: Map<string, Array<{ path: string; sourceInfo?: SourceInfo }>>;
		}>,
		options: {
			formatPath: (item: { path: string; sourceInfo?: SourceInfo }) => string;
			formatPackagePath: (item: { path: string; sourceInfo?: SourceInfo }, source: string) => string;
		},
	): string {
		const lines: string[] = [];

		for (const group of groups) {
			lines.push(`  ${theme.fg("accent", group.scope)}`);

			const sortedPaths = [...group.paths].sort((a, b) => a.path.localeCompare(b.path));
			for (const item of sortedPaths) {
				lines.push(theme.fg("dim", `    ${options.formatPath(item)}`));
			}

			const sortedPackages = Array.from(group.packages.entries()).sort(([a], [b]) => a.localeCompare(b));
			for (const [source, items] of sortedPackages) {
				lines.push(`    ${theme.fg("mdLink", source)}`);
				const sortedPackagePaths = [...items].sort((a, b) => a.path.localeCompare(b.path));
				for (const item of sortedPackagePaths) {
					lines.push(theme.fg("dim", `      ${options.formatPackagePath(item, source)}`));
				}
			}
		}

		return lines.join("\n");
	}

	private findSourceInfoForPath(p: string, sourceInfos: Map<string, SourceInfo>): SourceInfo | undefined {
		const exact = sourceInfos.get(p);
		if (exact) return exact;

		let current = p;
		while (current.includes("/")) {
			current = current.substring(0, current.lastIndexOf("/"));
			const parent = sourceInfos.get(current);
			if (parent) return parent;
		}

		return undefined;
	}

	private formatPathWithSource(p: string, sourceInfo?: SourceInfo): string {
		if (sourceInfo) {
			const shortPath = this.getShortPath(p, sourceInfo);
			const { label, scopeLabel } = this.getDisplaySourceInfo(sourceInfo);
			const labelText = scopeLabel ? `${label} (${scopeLabel})` : label;
			return `${labelText} ${shortPath}`;
		}
		return this.formatDisplayPath(p);
	}

	private formatDiagnostics(diagnostics: readonly ResourceDiagnostic[], sourceInfos: Map<string, SourceInfo>): string {
		const lines: string[] = [];

		// Group collision diagnostics by name
		const collisions = new Map<string, ResourceDiagnostic[]>();
		const otherDiagnostics: ResourceDiagnostic[] = [];

		for (const d of diagnostics) {
			if (d.type === "collision" && d.collision) {
				const list = collisions.get(d.collision.name) ?? [];
				list.push(d);
				collisions.set(d.collision.name, list);
			} else {
				otherDiagnostics.push(d);
			}
		}

		// Format collision diagnostics grouped by name
		for (const [name, collisionList] of collisions) {
			const first = collisionList[0]?.collision;
			if (!first) continue;
			lines.push(theme.fg("warning", `  "${name}" collision:`));
			lines.push(
				theme.fg(
					"dim",
					`    ${theme.fg("success", "✓")} ${this.formatPathWithSource(first.winnerPath, this.findSourceInfoForPath(first.winnerPath, sourceInfos))}`,
				),
			);
			for (const d of collisionList) {
				if (d.collision) {
					lines.push(
						theme.fg(
							"dim",
							`    ${theme.fg("warning", "✗")} ${this.formatPathWithSource(d.collision.loserPath, this.findSourceInfoForPath(d.collision.loserPath, sourceInfos))} (skipped)`,
						),
					);
				}
			}
		}

		for (const d of otherDiagnostics) {
			if (d.path) {
				const formattedPath = this.formatPathWithSource(d.path, this.findSourceInfoForPath(d.path, sourceInfos));
				lines.push(theme.fg(d.type === "error" ? "error" : "warning", `  ${formattedPath}`));
				lines.push(theme.fg(d.type === "error" ? "error" : "warning", `    ${d.message}`));
			} else {
				lines.push(theme.fg(d.type === "error" ? "error" : "warning", `  ${d.message}`));
			}
		}

		return lines.join("\n");
	}

	private showLoadedResources(options?: {
		extensions?: Array<{ path: string; sourceInfo?: SourceInfo }>;
		force?: boolean;
		showDiagnosticsWhenQuiet?: boolean;
	}): void {
		// Resource rendering is idempotent; chat clears no longer clear this separate container.
		this.loadedResourcesContainer.clear();

		const showListing = options?.force || this.shouldShowStartupDetails();
		const showDiagnostics = showListing || options?.showDiagnosticsWhenQuiet === true;
		if (!showListing && !showDiagnostics) {
			return;
		}

		const sectionHeader = (name: string, color: ThemeColor = "mdHeading") => theme.fg(color, `[${name}]`);
		const formatCompactList = (items: string[], options?: { sort?: boolean }): string => {
			const labels = items.map((item) => item.trim()).filter((item) => item.length > 0);
			if (options?.sort !== false) {
				labels.sort((a, b) => a.localeCompare(b));
			}
			return theme.fg("dim", `  ${labels.join(", ")}`);
		};
		// Bodies are built on demand so the listing follows theme changes.
		const addLoadedSection = (
			name: string,
			collapsedBody: () => string,
			expandedBody = collapsedBody,
			color: ThemeColor = "mdHeading",
		): void => {
			const section = new ExpandableText(
				() => `${sectionHeader(name, color)}\n${collapsedBody()}`,
				() => `${sectionHeader(name, color)}\n${expandedBody()}`,
				this.getStartupExpansionState(),
				0,
				0,
			);
			this.loadedResourcesContainer.addChild(section);
			this.loadedResourcesContainer.addChild(new Spacer(1));
		};

		const skillsResult = this.session.resourceLoader.getSkills();
		const promptsResult = this.session.resourceLoader.getPrompts();
		const themesResult = this.session.resourceLoader.getThemes();
		const extensions =
			options?.extensions ??
			this.session.resourceLoader
				.getExtensions()
				.extensions.filter((extension) => !extension.hidden)
				.map((extension) => ({
					path: extension.path,
					sourceInfo: extension.sourceInfo,
				}));
		const sourceInfos = new Map<string, SourceInfo>();
		for (const extension of extensions) {
			if (extension.sourceInfo) {
				sourceInfos.set(extension.path, extension.sourceInfo);
			}
		}
		for (const skill of skillsResult.skills) {
			if (skill.sourceInfo) {
				sourceInfos.set(skill.filePath, skill.sourceInfo);
			}
		}
		for (const prompt of promptsResult.prompts) {
			if (prompt.sourceInfo) {
				sourceInfos.set(prompt.filePath, prompt.sourceInfo);
			}
		}
		for (const loadedTheme of themesResult.themes) {
			if (loadedTheme.sourcePath && loadedTheme.sourceInfo) {
				sourceInfos.set(loadedTheme.sourcePath, loadedTheme.sourceInfo);
			}
		}

		if (showListing) {
			const systemPromptSource = this.session.resourceLoader.getSystemPromptSource();
			const contextFiles = [
				...(systemPromptSource ? [systemPromptSource] : []),
				...this.session.resourceLoader.getAppendSystemPromptSources(),
				...this.session.resourceLoader.getAgentsFiles().agentsFiles,
			];
			if (contextFiles.length > 0) {
				this.loadedResourcesContainer.addChild(new Spacer(1));
				const contextList = () =>
					contextFiles.map((f) => theme.fg("dim", `  ${this.formatDisplayPath(f.path)}`)).join("\n");
				const contextCompactList = () =>
					formatCompactList(
						contextFiles.map((contextFile) => this.formatContextPath(contextFile.path)),
						{ sort: false },
					);
				addLoadedSection("Context", contextCompactList, contextList);
			}

			const skills = skillsResult.skills;
			if (skills.length > 0) {
				const groups = this.buildScopeGroups(
					skills.map((skill) => ({ path: skill.filePath, sourceInfo: skill.sourceInfo })),
				);
				const skillList = () =>
					this.formatScopeGroups(groups, {
						formatPath: (item) => this.formatDisplayPath(item.path),
						formatPackagePath: (item) => this.getShortPath(item.path, item.sourceInfo),
					});
				const skillCompactList = () => formatCompactList(skills.map((skill) => skill.name));
				addLoadedSection("Skills", skillCompactList, skillList);
			}

			const templates = this.session.promptTemplates;
			if (templates.length > 0) {
				const groups = this.buildScopeGroups(
					templates.map((template) => ({ path: template.filePath, sourceInfo: template.sourceInfo })),
				);
				const templateByPath = new Map(templates.map((t) => [t.filePath, t]));
				const templateList = () =>
					this.formatScopeGroups(groups, {
						formatPath: (item) => {
							const template = templateByPath.get(item.path);
							return template ? `/${template.name}` : this.formatDisplayPath(item.path);
						},
						formatPackagePath: (item) => {
							const template = templateByPath.get(item.path);
							return template ? `/${template.name}` : this.formatDisplayPath(item.path);
						},
					});
				const promptCompactList = () => formatCompactList(templates.map((template) => `/${template.name}`));
				addLoadedSection("Prompts", promptCompactList, templateList);
			}

			if (extensions.length > 0) {
				const groups = this.buildScopeGroups(extensions);
				const extList = () =>
					this.formatScopeGroups(groups, {
						formatPath: (item) => this.formatExtensionDisplayPath(item.path),
						formatPackagePath: (item) =>
							this.formatExtensionDisplayPath(this.getShortPath(item.path, item.sourceInfo)),
					});
				const extensionLabels = this.getCompactExtensionLabels(extensions);
				const extensionCompactList = () => formatCompactList(extensionLabels);
				addLoadedSection("Extensions", extensionCompactList, extList, "mdHeading");
			}
		}

		if (showDiagnostics) {
			const skillDiagnostics = skillsResult.diagnostics;
			if (skillDiagnostics.length > 0) {
				const warningLines = () => this.formatDiagnostics(skillDiagnostics, sourceInfos);
				this.loadedResourcesContainer.addChild(
					new ThemedText(() => `${theme.fg("warning", "[Skill warnings]")}\n${warningLines()}`, 0, 0),
				);
				this.loadedResourcesContainer.addChild(new Spacer(1));
			}

			const promptDiagnostics = promptsResult.diagnostics;
			if (promptDiagnostics.length > 0) {
				const warningLines = () => this.formatDiagnostics(promptDiagnostics, sourceInfos);
				this.loadedResourcesContainer.addChild(
					new ThemedText(() => `${theme.fg("warning", "[Prompt conflicts]")}\n${warningLines()}`, 0, 0),
				);
				this.loadedResourcesContainer.addChild(new Spacer(1));
			}

			const extensionDiagnostics: ResourceDiagnostic[] = [];
			const extensionsResult = this.session.resourceLoader.getExtensions();
			for (const error of extensionsResult.errors) {
				extensionDiagnostics.push({ type: "error", message: error.error, path: error.path });
			}
			for (const warning of extensionsResult.warnings ?? []) {
				extensionDiagnostics.push({ type: "warning", message: warning.warning, path: warning.path });
			}

			const commandDiagnostics = this.session.extensionRunner.getCommandDiagnostics();
			extensionDiagnostics.push(...commandDiagnostics);
			extensionDiagnostics.push(...this.getBuiltInCommandConflictDiagnostics(this.session.extensionRunner));

			const shortcutDiagnostics = this.session.extensionRunner.getShortcutDiagnostics();
			extensionDiagnostics.push(...shortcutDiagnostics);

			if (extensionDiagnostics.length > 0) {
				const warningLines = () => this.formatDiagnostics(extensionDiagnostics, sourceInfos);
				this.loadedResourcesContainer.addChild(
					new ThemedText(() => `${theme.fg("warning", "[Extension issues]")}\n${warningLines()}`, 0, 0),
				);
				this.loadedResourcesContainer.addChild(new Spacer(1));
			}

			const themeDiagnostics = themesResult.diagnostics;
			if (themeDiagnostics.length > 0) {
				const warningLines = () => this.formatDiagnostics(themeDiagnostics, sourceInfos);
				this.loadedResourcesContainer.addChild(
					new ThemedText(() => `${theme.fg("warning", "[Theme conflicts]")}\n${warningLines()}`, 0, 0),
				);
				this.loadedResourcesContainer.addChild(new Spacer(1));
			}
		}
	}

	/**
	 * Initialize the extension system with TUI-based UI context.
	 */
	private async bindCurrentSessionExtensions(): Promise<void> {
		const uiContext = this.createExtensionUIContext();
		await this.session.bindExtensions({
			uiContext,
			mode: "tui",
			managedHost: this.options?.managedRestart?.host,
			abortHandler: () => {
				this.restoreQueuedMessagesToEditor({ abort: true });
			},
			commandContextActions: {
				waitForIdle: () => this.session.waitForIdle(),
				newSession: async (options) => {
					const handoff = sessionHandoff(options?.withSession);
					try {
						return await this.runtimeHost.newSession({ ...options, withSession: handoff.withSession });
					} catch (error: unknown) {
						if (handoff.started) throw error;
						return this.handleRuntimeReplacementError("Failed to create session", error);
					}
				},
				fork: async (entryId, options) => {
					const handoff = sessionHandoff(options?.withSession);
					try {
						return await this.forkSession(entryId, { ...options, withSession: handoff.withSession });
					} catch (error: unknown) {
						if (handoff.started) throw error;
						return this.handleRuntimeReplacementError("Failed to fork session", error);
					}
				},
				navigateTree: async (targetId, options) => {
					const entry = this.sessionManager.getEntry(targetId);
					const result = await this.session.navigateTree(targetId, {
						summarize: options?.summarize,
						customInstructions: options?.customInstructions,
						replaceInstructions: options?.replaceInstructions,
						label: options?.label,
					});
					if (result.cancelled) {
						return { cancelled: true };
					}

					disposeChatContainer(
						this.chatContainer,
						this.pendingTools ? new Set(this.pendingTools.values()) : undefined,
					);
					this.lastFailedTurnComponents = [];
					this.activeRetryErrorComponents = [];
					this.renderInitialMessages();
					this.showUnsavedRows();
					this.restoreTreeEditorText(entry, result.editorText);
					this.showStatus("Navigated to selected point");
					void this.flushCompactionQueue({ willRetry: false });
					return { cancelled: false };
				},
				switchSession: async (sessionPath, options) => {
					return this.handleResumeSession(sessionPath, options);
				},
				reload: () => this.handleReloadCommand(),
			},
			shutdownHandler: () => {
				this.shutdownRequested = true;
				if (this.session.isIdle) {
					void this.shutdown({ fromExtension: true });
				}
			},
			onError: (error) => {
				this.showExtensionError(error.extensionPath, error.error, error.stack);
			},
		});

		if (this.runtimeExiting) return;
		setRegisteredThemes(this.session.resourceLoader.getThemes().themes);
		this.setupAutocompleteProvider();

		const extensionRunner = this.session.extensionRunner;
		this.setupExtensionShortcuts(extensionRunner);
		this.showLoadedResources({ force: false, showDiagnosticsWhenQuiet: true });
		this.showStartupNoticesIfNeeded();
	}

	private applyFullscreenScrollbarSetting(): void {
		this.transcriptScrollView?.setScrollbar(this.settingsManager.getFullscreenScrollbar());
	}

	private unsubscribeImageReady?: () => void;
	private unsubscribeCapabilitiesChange?: () => void;

	/** Lets extension and UI images use the protocol's image encoder; tool results also register lazily. */
	private ensureImageEncoders(): void {
		this.unsubscribeImageReady ??= onAsyncImageReady(() => this.ui.requestRender());
		this.unsubscribeCapabilitiesChange ??= onCapabilitiesChange(() => this.ensureImageEncoders());
		ensureImageEncoders(() => {
			this.ui.invalidate();
			this.ui.requestRender();
		});
	}

	private applyRuntimeSettings(): void {
		setCapabilityOverrides(this.settingsManager.getTerminalCapabilityOverrides());
		this.ensureImageEncoders();
		applyHttpProxySettings(this.settingsManager.getGlobalSettings().httpProxy);
		configureHttpDispatcher(this.settingsManager.getHttpIdleTimeoutMs());
		this.applyFullscreenScrollbarSetting();
		if (this.renderer instanceof TuiAltScreen) {
			this.renderer.setCopyOnSelect(this.settingsManager.getFullscreenCopyOnSelect());
			this.renderer.setWheelScrollLines(this.settingsManager.getFullscreenWheelScrollLines());
		}
		this.footer.setSession(this.session);
		this.footer.setAutoCompactEnabled(this.session.autoCompactionEnabled);
		this.footerDataProvider.setCwd(this.sessionManager.getCwd());
		this.hideThinkingBlock = this.settingsManager.getHideThinkingBlock();
		this.outputPad = this.settingsManager.getOutputPad();
		this.ui.setShowHardwareCursor(this.settingsManager.getShowHardwareCursor());
		const clearOnShrink = this.settingsManager.getClearOnShrink();
		this.ui.setClearOnShrink(clearOnShrink);
		if (!clearOnShrink && !this.activeStatusIndicator) {
			this.statusContainer.clear();
		}
		const editorPaddingX = this.settingsManager.getEditorPaddingX();
		const autocompleteMaxVisible = this.settingsManager.getAutocompleteMaxVisible();
		this.defaultEditor.setPaddingX(editorPaddingX);
		this.defaultEditor.setAutocompleteMaxVisible(autocompleteMaxVisible);
		if (this.editor !== this.defaultEditor) {
			this.editor.setPaddingX?.(editorPaddingX);
			this.editor.setAutocompleteMaxVisible?.(autocompleteMaxVisible);
		}
	}

	private showRuntimeDiagnostics(diagnostics: readonly AgentSessionRuntimeDiagnostic[]): void {
		for (const diagnostic of diagnostics) {
			if (diagnostic.type === "error") {
				this.showError(diagnostic.message);
			} else if (diagnostic.type === "warning") {
				this.showWarning(diagnostic.message);
			} else {
				this.showStatus(diagnostic.message);
			}
		}
	}

	private async rebindCurrentSession(options: { renderBeforeBind?: boolean } = {}): Promise<void> {
		InteractiveMode.cancelEmptySessionResumeHint(this);
		const session = this.session;

		this.unsubscribe?.();
		this.unsubscribe = undefined;
		this.programStatus.reset();
		this.programResume?.report();
		this.applyRuntimeSettings();

		if (options.renderBeforeBind) {
			this.renderCurrentSessionState();
			this.subscribeToAgent();
		}

		session.bindWorkingSessionHost({
			kind: "tui",
			readiness: () => {
				const blockers: string[] = [];
				if (this.editor.getText().length) blockers.push("Unsent editor text");
				if (this.editor !== this.defaultEditor) blockers.push("Custom editor memory");
				if (this.editorContainer.children[0] !== this.editor || this.renderer.hasOverlayEntries)
					blockers.push("Native dialog or overlay");
				if (!this.isShuttingDown && (!this.isInitialized || process.stdin.isPaused()))
					blockers.push("Native terminal is not ready");
				return { blockers };
			},
			capture: () => {
				const draft = this.editor.getExpandedText?.() ?? this.editor.getText();
				const rejectedEditorPrompts = rejectedPrompts(this.editorSubmissions);
				return {
					tuiMode: this.options.tuiMode,
					pendingUserInputs: this.pendingUserInputs,
					compactionQueuedMessages: this.compactionQueuedMessages,
					...(rejectedEditorPrompts.length && { rejectedEditorPrompts }),
					draft,
					...(this.draftAttachments && {
						draftAttachments: [...this.draftAttachments].filter(([marker]) =>
							this.editor.atomicMarkers?.includes(marker),
						),
					}),
					compactView: this.compactView,
					toolOutputExpanded: this.toolOutputExpanded,
				};
			},
			restore: (data) => {
				let draftAttachments: unknown = [];
				let rejectedEditorPrompts: unknown = [];
				if (data && typeof data === "object") {
					if ("draftAttachments" in data) draftAttachments = data.draftAttachments;
					else if ("draftImages" in data) draftAttachments = data.draftImages;
					if ("rejectedEditorPrompts" in data) rejectedEditorPrompts = data.rejectedEditorPrompts;
				}
				if (
					!data ||
					typeof data !== "object" ||
					!("tuiMode" in data) ||
					(data.tuiMode !== "regular" && data.tuiMode !== "fullscreen") ||
					!("pendingUserInputs" in data) ||
					!Array.isArray(data.pendingUserInputs) ||
					!data.pendingUserInputs.every((input) => typeof input === "string" || isQueuedPrompt(input)) ||
					!("compactionQueuedMessages" in data) ||
					!Array.isArray(data.compactionQueuedMessages) ||
					!data.compactionQueuedMessages.every(isCompactionQueuedMessage) ||
					!Array.isArray(rejectedEditorPrompts) ||
					!rejectedEditorPrompts.every(isCompactionQueuedMessage) ||
					!("draft" in data) ||
					typeof data.draft !== "string" ||
					!Array.isArray(draftAttachments) ||
					!draftAttachments.every(
						(entry) => Array.isArray(entry) && typeof entry[0] === "string" && isMediaContent(entry[1]),
					) ||
					!("compactView" in data) ||
					![true, false, "hybrid"].includes(data.compactView as CompactView) ||
					!("toolOutputExpanded" in data) ||
					typeof data.toolOutputExpanded !== "boolean"
				)
					throw new Error("Invalid native TUI working-session buffers");
				this.switchTuiMode(data.tuiMode);
				this.pendingUserInputs = [
					...this.pendingUserInputs,
					...data.pendingUserInputs.map(normalizeRestoredPendingInput),
				];
				this.compactionQueuedMessages = data.compactionQueuedMessages.map(normalizeRestoredCompactionPrompt);
				for (const prompt of rejectedEditorPrompts) {
					this.editorSubmissions.add({ prompt: normalizeRestoredEditorPrompt(prompt), kind: "rejected" });
				}
				this.draftAttachments = draftAttachments.length ? new Map(draftAttachments) : undefined;
				this.editor.setText(data.draft);
				this.editor.atomicMarkers = [...(this.draftAttachments?.keys() ?? [])];
				this.compactView = data.compactView as CompactView;
				this.toolOutputExpanded = data.toolOutputExpanded;
				this.chatContainer.setCompactView(this.compactView);
				this.chatContainer.setExpanded(this.toolOutputExpanded);
				const activeHeader = this.customHeader ?? this.builtInHeader;
				if (isExpandable(activeHeader)) {
					activeHeader.setExpanded(this.getStartupExpansionState());
				}
				this.restoredInputPaused = true;
			},
		});
		await this.bindCurrentSessionExtensions();

		if (this.runtimeExiting || this.session !== session) {
			return;
		}

		if (!options.renderBeforeBind) {
			this.subscribeToAgent();
		}

		await this.updateAvailableProviderCount();
		if (this.runtimeExiting) return;
		this.updateEditorBorderColor();
		this.updateTerminalTitle();
		session.setWorkingSessionReady(true);
		this.updatePendingMessagesDisplay();
	}

	private async handleRuntimeReplacementError(prefix: string, error: unknown): Promise<{ cancelled: true }> {
		const message = error instanceof Error ? error.message : String(error);
		this.showError(`${prefix}: ${message}`);
		if (error instanceof SettingsPersistenceError) return { cancelled: true };
		const extensionHint = this.getCrashExtensionHint(error);
		if (extensionHint) {
			this.chatContainer.addChild(new ThemedText(() => theme.fg("warning", extensionHint), this.outputPad, 0));
		}
		if (this.recordCrash("fatal_error", error)) {
			const instructions = this.crashReportInstructions();
			this.chatContainer.addChild(new ThemedText(() => theme.fg("muted", instructions), this.outputPad, 0));
		}
		stopThemeWatcher();
		await this.stop("transcript");
		await flushStdout();
		process.exit(1);
	}

	private getCrashExtensionHint(error: unknown): string | undefined {
		try {
			return formatCrashExtensionHint(
				findExtensionStackMatches(
					error instanceof Error ? error.stack : undefined,
					this.session.resourceLoader.getExtensions().extensions,
				),
			);
		} catch {
			return undefined;
		}
	}

	/** Persist a crash (or lost terminal) so the next start can tell the user. Returns false when nothing was written. */
	private recordCrash(kind: CrashRecord["kind"], error: unknown): boolean {
		try {
			return (
				recordCrash({
					kind,
					error,
					sessionFile: this.session.sessionFile,
					cwd: this.session.sessionManager.getCwd(),
				}) !== undefined
			);
		} catch {
			return false;
		}
	}

	private crashReportInstructions(): string {
		const resume = this.session.sessionFile ? `run \`${APP_NAME} -r\` to resume the session, then` : "start pi and";
		return `To report this crash: ${resume} run /bug. The crash details are attached automatically.`;
	}

	private suggestBugReport(): void {
		if (this.bugReportHintShown) return;
		this.bugReportHintShown = true;
		this.chatContainer.addChild(
			new ThemedText(
				() =>
					theme.fg("muted", `If this looks like a ${APP_NAME} bug, use /bug to send a report to the developers.`),
				this.outputPad,
				0,
			),
		);
		this.ui.requestRender();
	}

	private maybeSuggestBugReport(message: AssistantMessage): void {
		if (message.stopReason !== "error" || isRetryableAssistantError(message)) return;
		if (/\b(?:abort(?:ed)?|cancel(?:l?ed)?)\b/i.test(message.errorMessage ?? "")) return;
		if (this.maybeShowInstallChangeWarning()) return;
		this.suggestBugReport();
	}

	/**
	 * After an error, check whether an update replaced or removed this install while the session ran.
	 * Code loaded on demand then fails with missing modules until restart (#10439). Returns true when
	 * the install changed.
	 */
	private maybeShowInstallChangeWarning(): boolean {
		if (this.installChangeWarningShown) return true;
		const change = detectInstallChange();
		if (!change) return false;
		this.installChangeWarningShown = true;
		const cause =
			change.kind === "updated"
				? `${APP_NAME} was updated to ${change.version} while this session was running (${VERSION})`
				: `The ${APP_NAME} installation this session runs from was removed or replaced`;
		const resumeCommand = formatResumeCommand(this.sessionManager);
		const restart = resumeCommand
			? `Restart with \`${resumeCommand}\` to continue this session.`
			: `Restart ${APP_NAME}.`;
		this.showWarning(`${cause}. Features that load code on demand can fail until restart. ${restart}`);
		return true;
	}

	private renderCurrentSessionState(): void {
		this.escapeOverrides.clear();
		this.loadedResourcesContainer.clear();
		disposeTranscript(this.chatContainer, this.pendingTools);
		this.lastFailedTurnComponents = [];
		this.activeRetryErrorComponents = [];
		this.pendingSummaryContainer.clear();
		this.pendingMessagesContainer.clear();
		this.pendingBashComponents = [];
		this.compactionQueuedMessages = [];
		this.editorSubmissions.clear();
		this.streamingComponent = undefined;
		this.streamingMessage = undefined;
		this.pendingMessageDiagnostics = undefined;
		this.renderInitialMessages();
	}

	/**
	 * Get a registered tool definition by name (for custom rendering).
	 */
	/**
	 * Extension-registered definition, falling back to the built-in one. The renderer components take
	 * whatever this returns, so they never reach into the tool registry themselves.
	 */
	private getRegisteredToolDefinition(toolName: string) {
		return this.session.extensionRunner.resolveToolRenderers(toolName, () =>
			withBuiltInRenderers(toolName, this.session.getToolDefinition(toolName)),
		);
	}

	private readonly isHiddenTool = (name: string) =>
		isHiddenTranscriptTool(name, this.getRegisteredToolDefinition(name));

	private getMarkdownTransformers(): MarkdownTransformer[] {
		return [this.mermaidMarkdownTransformer, ...this.session.extensionRunner.getMarkdownTransformers()];
	}

	/** Markdown of a changelog or release note that runs the Markdown transformers of the `changelog` type. */
	private createChangelogMarkdown(
		markdown: string,
		paddingX: number,
		paddingY: number,
		defaultTextStyle?: DefaultTextStyle,
	): Markdown {
		return new Markdown(markdown, paddingX, paddingY, this.getMarkdownThemeWithSettings(), defaultTextStyle, {
			transform: createMarkdownTransform("changelog", () => false, this.getMarkdownTransformers()),
		});
	}

	/**
	 * Set up keyboard shortcuts registered by extensions.
	 */
	private setupExtensionShortcuts(extensionRunner: ExtensionRunner): void {
		const shortcuts = extensionRunner.getShortcuts(this.keybindings.getEffectiveConfig());
		if (shortcuts.size === 0) return;

		// Create a context for shortcut handlers
		const createContext = (): ExtensionContext => ({
			ui: extensionRunner.getUIContext(),
			mode: "tui",
			managedHost: this.options?.managedRestart?.host,
			hasUI: true,
			cwd: this.sessionManager.getCwd(),
			agentDir: this.session.agentDir,
			executionCwd: this.session.executionCwd,
			sessionManager: this.sessionManager,
			modelRegistry: extensionRunner.getModelRegistry(),
			model: this.session.model,
			scopedModels: this.session.scopedModels,
			thinkingLevel: this.session.thinkingLevel,
			persistent: this.session.persistent,
			persistentProtocol: this.session.persistentProtocol,
			isIdle: () => this.session.isIdle,
			isProjectTrusted: () => this.settingsManager.isProjectTrusted(),
			signal: this.session.agent.signal,
			abort: () => {
				this.restoreQueuedMessagesToEditor({ abort: true });
			},
			hasPendingMessages: () => this.session.hasPendingMessages,
			shutdown: () => {
				this.shutdownRequested = true;
			},
			tryShutdownIfIdle: extensionRunner.createContext().tryShutdownIfIdle,
			getContextUsage: () => this.session.getContextUsage(),
			compact: (options) => {
				void (async () => {
					try {
						const result = await this.session.compact(options?.customInstructions);
						options?.onComplete?.(result);
					} catch (error) {
						const err = error instanceof Error ? error : new Error(String(error));
						options?.onError?.(err);
					}
				})();
			},
			getSystemPrompt: () => this.session.systemPrompt,
		});

		// Set up the extension shortcut handler on the default editor
		this.defaultEditor.onExtensionShortcut = (data: string) => {
			for (const [shortcutStr, shortcut] of shortcuts) {
				// Cast to KeyId - extension shortcuts use the same format
				if (matchesKey(data, shortcutStr as KeyId)) {
					// Run handler async, don't block input
					this.session.workingSessionGate
						.run(async () => shortcut.handler(createContext()))
						.catch((err) => {
							if (extensionRunner.uiSignal.aborted) return;
							this.showError(`Shortcut handler error: ${err instanceof Error ? err.message : String(err)}`);
						});
					return true;
				}
			}
			return false;
		};
	}

	/**
	 * Set extension status text in the footer.
	 */
	private setExtensionStatus(key: string, text: string | undefined): void {
		if (this.footerDataProvider.setExtensionStatus(key, text)) this.ui.requestRender();
	}

	private setEditorWorkingStatusIndicator(indicator: StatusIndicator | undefined): boolean {
		this.defaultEditor.setWorkingStatusIndicator(undefined);
		const editor = isEmbeddedStatus(this.editor) ? this.editor : undefined;
		// The border indicator isn't a layout child. Target its editor so the transcript stays cached.
		if (indicator) indicator.renderTarget = editor;
		editor?.setWorkingStatusIndicator(indicator);
		return editor !== undefined;
	}

	private showStatusIndicator(indicator: StatusIndicator): void {
		this.activeStatusIndicator?.dispose();
		this.activeStatusIndicator = indicator;
		this.statusContainer.clear();
		this.setEditorWorkingStatusIndicator(undefined);
		if (!this.setEditorWorkingStatusIndicator(indicator)) this.statusContainer.addChild(indicator);
	}

	private clearStatusIndicator(kind?: StatusIndicator["kind"]): void {
		if (kind && this.activeStatusIndicator?.kind !== kind) {
			return;
		}
		const clearedIndicator = this.activeStatusIndicator;
		const clearedIndicatorWasEmbedded = clearedIndicator?.renderTarget !== undefined;
		clearedIndicator?.dispose();
		this.activeStatusIndicator = undefined;
		this.statusContainer.clear();
		this.setEditorWorkingStatusIndicator(undefined);
		if (
			clearedIndicator &&
			!clearedIndicatorWasEmbedded &&
			this.options.tuiMode === "regular" &&
			this.ui.getClearOnShrink()
		) {
			this.statusContainer.addChild(this.idleStatus);
		}
	}

	private showWorkingStatusIndicator(): void {
		const colorFn = isEmbeddedStatus(this.editor)
			? (text: string) =>
					(this.editor.borderColor ?? theme.getThinkingBorderColor(this.session.thinkingLevel || "off"))(text)
			: undefined;
		this.showStatusIndicator(
			new WorkingStatusIndicator(this.ui, this.getEffectiveWorkingMessage(), this.workingIndicatorOptions, colorFn),
		);
	}

	private getEffectiveWorkingMessage(): string {
		return this.workingMessage ?? this.prefillProgressMessage ?? this.defaultWorkingMessage;
	}

	private setWorkingVisible(visible: boolean): void {
		this.workingVisible = visible;
		if (!visible) {
			this.clearStatusIndicator("working");
			this.ui.requestRender();
			return;
		}
		if (this.session.isStreaming && this.activeStatusIndicator?.kind !== "working") {
			this.showWorkingStatusIndicator();
		}
		this.ui.requestRender();
	}

	private setWorkingIndicator(options?: WorkingIndicatorOptions): void {
		this.workingIndicatorOptions = options;
		if (this.activeStatusIndicator?.kind === "working") {
			this.activeStatusIndicator.setIndicator(options);
		}
		this.ui.requestRender();
	}

	private setHiddenThinkingLabel(label?: string): void {
		this.hiddenThinkingLabel = label ?? this.defaultHiddenThinkingLabel;
		for (const child of this.chatContainer.children) {
			if (child instanceof AssistantMessageComponent) {
				child.setHiddenThinkingLabel(this.hiddenThinkingLabel);
			}
		}
		if (this.streamingComponent) {
			this.streamingComponent.setHiddenThinkingLabel(this.hiddenThinkingLabel);
		}
		this.ui.requestRender();
	}

	/**
	 * Set an extension widget (string array or custom component).
	 */
	private setExtensionWidget(
		key: string,
		content: string[] | ((tui: TUI, thm: Theme) => Component & { dispose?(): void }) | undefined,
		options?: ExtensionWidgetOptions,
	): void {
		const placement = options?.placement ?? "aboveEditor";
		const removeExisting = (map: Map<string, Component & { dispose?(): void }>) => {
			const existing = map.get(key);
			if (existing?.dispose) existing.dispose();
			map.delete(key);
		};

		removeExisting(this.extensionWidgetsAbove);
		removeExisting(this.extensionWidgetsBelow);

		if (content === undefined) {
			this.renderWidgets();
			return;
		}

		let component: Component & { dispose?(): void };

		if (Array.isArray(content)) {
			// Wrap string array in a Container with Text components
			const container = new Container();
			for (const line of content.slice(0, InteractiveMode.MAX_WIDGET_LINES)) {
				container.addChild(new Text(line, 1, 0));
			}
			if (content.length > InteractiveMode.MAX_WIDGET_LINES) {
				container.addChild(new ThemedText(() => theme.fg("muted", "... (widget truncated)"), 1, 0));
			}
			component = container;
		} else {
			// Factory function - create component
			component = content(this.ui, theme);
		}

		const targetMap = placement === "belowEditor" ? this.extensionWidgetsBelow : this.extensionWidgetsAbove;
		targetMap.set(key, component);
		this.renderWidgets();
	}

	private clearExtensionWidgets(): void {
		try {
			for (const widgets of [this.extensionWidgetsAbove, this.extensionWidgetsBelow]) {
				for (const [key, widget] of widgets) {
					widgets.delete(key);
					widget.dispose?.();
				}
			}
		} finally {
			this.renderWidgets();
		}
	}

	private resetExtensionUI(): void {
		this.setExtensionFooter(undefined);
		this.setExtensionHeader(undefined);
		this.clearExtensionWidgets();
		this.clearExtensionTerminalInputListeners();
		this.footerDataProvider.clearExtensionStatuses();
		this.footer.invalidate();
		this.autocompleteProviderWrappers = [];
		this.setCustomEditorComponent(undefined);
		this.setupAutocompleteProvider();
		this.defaultEditor.onExtensionShortcut = undefined;
		this.updateTerminalTitle();
		this.workingMessage = undefined;
		this.prefillProgressMessage = undefined;
		this.turnHasAssistantDelta = false;
		this.workingVisible = true;
		this.setWorkingIndicator();
		if (this.activeStatusIndicator?.kind === "working") {
			this.activeStatusIndicator.setMessage(
				`${this.defaultWorkingMessage} (${keyText("app.interrupt")} to interrupt)`,
			);
		}
		this.setHiddenThinkingLabel();
	}

	// Maximum total widget lines to prevent viewport overflow
	private static readonly MAX_WIDGET_LINES = 10;

	/**
	 * Render all extension widgets to the widget container.
	 */
	private renderWidgets(): void {
		if (!this.widgetContainerAbove || !this.widgetContainerBelow) return;
		this.renderWidgetContainer(this.widgetContainerAbove, this.extensionWidgetsAbove);
		this.renderWidgetContainer(this.widgetContainerBelow, this.extensionWidgetsBelow);
		this.ui.requestRender();
	}

	private renderWidgetContainer(container: Container, widgets: Map<string, Component & { dispose?(): void }>): void {
		container.clear();
		if (container === this.widgetContainerAbove) container.addChild(this.createReplySpacer());
		for (const component of widgets.values()) {
			container.addChild(component);
		}
	}

	/** The first above-editor widget row is shared by Reply and Jump to Latest. */
	private createReplySpacer(): Component {
		const blank = [""];
		let left = 0;
		let right = 0;
		return {
			render: (width) => {
				left = right = 0;
				if (!this.selectedTranscriptText()) return blank;
				const key = keyDisplayText("app.message.reply");
				const label = `  Reply${key ? ` · ${key}` : ""}  `;
				const button = visibleWidth(label) <= width - 2 ? label : "Reply".slice(0, Math.max(1, width - 2));
				const size = visibleWidth(button);
				// Leave one cell for the compact jump control and one between the two targets.
				left = Math.min(Math.floor((width - size) / 2), Math.max(0, width - size - 2));
				right = left + size;
				return [" ".repeat(left) + theme.bg("selectedBg", theme.bold(theme.fg("text", button)))];
			},
			handleMouse: (event) => {
				if (event.type !== "press" || event.button !== "left" || event.x < left || event.x >= right) return;
				if (this.replyToSelection()) return { handled: true };
			},
			invalidate() {},
		};
	}

	private selectedTranscriptText(): string | undefined {
		if (!(this.renderer instanceof TuiAltScreen) || !this.transcriptScrollView) return;
		if (this.renderer.hasOverlay() || this.renderer.getFocusedComponent() !== this.editor) return;
		const text = this.renderer.getCompletedSelectionText(this.transcriptScrollView);
		return text?.trim() ? text : undefined;
	}

	private replyToSelection(): boolean {
		const text = this.selectedTranscriptText();
		if (!text) return false;
		const draft = this.editor.insertTextAt
			? this.editor.getText()
			: (this.editor.getExpandedText?.() ?? this.editor.getText());
		const insertion = replyInsertion(draft, text, this.editor.getCursor?.());
		if (this.editor.insertTextAt) this.editor.insertTextAt(insertion.offset, insertion.text, insertion.cursor);
		else this.editor.setText(draft.slice(0, insertion.offset) + insertion.text + draft.slice(insertion.offset));
		if (this.renderer instanceof TuiAltScreen) this.renderer.resetTextSelection();
		this.ui.requestRender();
		return true;
	}

	/**
	 * Set a custom footer component, or restore the built-in footer.
	 */
	private setExtensionFooter(
		factory:
			| ((tui: TUI, thm: Theme, footerData: ReadonlyFooterDataProvider) => Component & { dispose?(): void })
			| undefined,
	): void {
		// Detach before calling extension code: even a failed dispose must never be retried.
		const previous = this.customFooter;
		this.customFooter = undefined;
		this.footerContainer.clear();
		this.footerContainer.addChild(this.footer);
		previous?.dispose?.();
		if (factory) {
			// Create and add custom footer, passing the data provider
			this.customFooter = factory(this.ui, theme, this.footerDataProvider);
			this.footerContainer.clear();
			this.footerContainer.addChild(this.customFooter);
		}

		this.ui.requestRender();
	}

	/**
	 * Set a custom header component, or restore the built-in header.
	 */
	private setExtensionHeader(factory: ((tui: TUI, thm: Theme) => Component & { dispose?(): void }) | undefined): void {
		// Header may not be initialized yet if called during early initialization
		if (!this.builtInHeader) {
			return;
		}

		const previous = this.customHeader;
		const index = this.headerContainer.children.indexOf(previous ?? this.builtInHeader);
		this.customHeader = undefined;
		if (index !== -1) this.headerContainer.children[index] = this.builtInHeader;
		previous?.dispose?.();

		if (factory) {
			// Create and add custom header
			this.customHeader = factory(this.ui, theme);
			if (isExpandable(this.customHeader)) {
				this.customHeader.setExpanded(this.toolOutputExpanded);
			}
			if (index !== -1) {
				this.headerContainer.children[index] = this.customHeader;
			} else {
				// If not found (e.g. builtInHeader was never added), add at the top
				this.headerContainer.children.unshift(this.customHeader);
			}
		} else if (isExpandable(this.builtInHeader)) {
			this.builtInHeader.setExpanded(this.toolOutputExpanded);
		}

		this.ui.requestRender();
	}

	private addExtensionTerminalInputListener(
		handler: (data: string) => { consume?: boolean; data?: string } | undefined,
	): () => void {
		const subscription = { handler, unsubscribe: this.ui.addInputListener(handler) };
		this.extensionTerminalInputSubscriptions.add(subscription);
		return () => {
			subscription.unsubscribe();
			this.extensionTerminalInputSubscriptions.delete(subscription);
		};
	}

	private rebindExtensionTerminalInputListeners(): void {
		for (const subscription of this.extensionTerminalInputSubscriptions) {
			subscription.unsubscribe();
			subscription.unsubscribe = this.ui.addInputListener(subscription.handler);
		}
	}

	private clearExtensionTerminalInputListeners(): void {
		for (const subscription of this.extensionTerminalInputSubscriptions) subscription.unsubscribe();
		this.extensionTerminalInputSubscriptions.clear();
	}

	/**
	 * Create the ExtensionUIContext for extensions.
	 */
	private createProjectTrustContext(cwd: string): ProjectTrustContext {
		const ui = this.createExtensionUIContext();
		return {
			cwd,
			mode: "tui",
			hasUI: true,
			ui: {
				select: ui.select,
				confirm: ui.confirm,
				input: ui.input,
				notify: ui.notify,
			},
		};
	}

	private createExtensionUIContext(): ExtensionUIContext {
		return {
			select: (title, options, opts) => this.showExtensionSelector(title, options, opts),
			confirm: (title, message, opts) => this.showExtensionConfirm(title, message, opts),
			input: (title, placeholder, opts) => this.showExtensionInput(title, placeholder, opts),
			notify: (message, type) => this.showExtensionNotify(message, type),
			onTerminalInput: (handler) => this.addExtensionTerminalInputListener(handler),
			setStatus: (key, text) => this.setExtensionStatus(key, text),
			setWorkingMessage: (message) => {
				this.workingMessage = message;
				if (this.activeStatusIndicator?.kind === "working") {
					this.activeStatusIndicator.setMessage(this.getEffectiveWorkingMessage());
				}
			},
			setWorkingVisible: (visible) => this.setWorkingVisible(visible),
			setWorkingIndicator: (options) => this.setWorkingIndicator(options),
			setHiddenThinkingLabel: (label) => this.setHiddenThinkingLabel(label),
			setWidget: (key, content, options) => this.setExtensionWidget(key, content, options),
			setFooter: (factory) => this.setExtensionFooter(factory),
			setHeader: (factory) => this.setExtensionHeader(factory),
			setTitle: (title) => this.ui.terminal.setTitle(title),
			custom: (factory, options) => this.showExtensionCustom(factory, options),
			pasteToEditor: (text) => {
				this.editor.handleInput(`\x1b[200~${text}\x1b[201~`);
				this.ui.requestRender();
			},
			setEditorText: (text) => {
				this.editor.setText(text);
				this.ui.requestRender();
			},
			getEditorText: () => this.editor.getExpandedText?.() ?? this.editor.getText(),
			runSlashCommand: (input) => this.runSlashCommand(input),
			getTranscriptSelection: (range) =>
				this.renderer instanceof TuiAltScreen && this.transcriptScrollView
					? this.renderer.getTranscriptSelection(this.transcriptScrollView, range)
					: undefined,
			editor: (title, prefill) => this.showExtensionEditor(title, prefill),
			addAutocompleteProvider: (factory) => {
				this.autocompleteProviderWrappers.push(factory);
				this.setupAutocompleteProvider();
			},
			setEditorComponent: (factory) => this.setCustomEditorComponent(factory),
			getEditorComponent: () => this.editorComponentFactory,
			get theme() {
				return theme;
			},
			getAllThemes: () => getAvailableThemesWithPaths(),
			getTheme: (name) => getThemeByName(name),
			setTheme: (themeOrName) => {
				if (themeOrName instanceof Theme) {
					return this.themeController.setThemeInstance(themeOrName);
				}
				const result = this.themeController.setThemeName(themeOrName);
				if (result.success) {
					if (this.settingsManager.getTheme() !== themeOrName) {
						this.settingsManager.setTheme(themeOrName);
					}
				}
				return result;
			},
			getToolsExpanded: () => this.toolOutputExpanded,
			setToolsExpanded: (expanded) => this.setToolsExpanded(expanded),
		};
	}

	/**
	 * Show an extension dialog in the editor slot.
	 * Dialogs form a stack: a new dialog hides the visible one, and closing the visible dialog shows
	 * the previous one again. Every dialog stays answerable, so no dialog promise is left pending,
	 * and dialogs opened from inside another dialog (for example a confirm from a custom component) work.
	 */
	private pushExtensionDialog(component: ExtensionDialogComponent, blocked?: BlockedStatus): void {
		this.disposeActiveSelector();
		this.extensionDialogs.push({ component, blocked });
		this.showTopExtensionDialog();
	}

	/** Remove an extension dialog. If it was visible, show the previous dialog or the editor. */
	private removeExtensionDialog(component: ExtensionDialogComponent): void {
		const index = this.extensionDialogs.findIndex((dialog) => dialog.component === component);
		if (index === -1) return;
		this.extensionDialogs.splice(index, 1);
		if (index === this.extensionDialogs.length) this.showTopExtensionDialog();
	}

	private showTopExtensionDialog(): void {
		const top = this.extensionDialogs.at(-1);
		const component = top?.component ?? this.editor;
		// A covered dialog or the editor missed invalidations while unmounted, such as a theme change.
		component.invalidate();
		this.editorContainer.clear();
		this.editorContainer.addChild(component);
		this.ui.setFocus(component);
		this.programStatus.setBlocked("extension-dialog", top?.blocked);
		this.ui.requestRender();
	}

	private showExtensionPrompt(
		title: string,
		opts: ExtensionUIDialogOptions | undefined,
		create: (finish: (value?: string) => void) => ExtensionDialogComponent,
	): Promise<string | undefined> {
		const lifetime = this.dialogSignal;
		const signal = lifetime && opts?.signal ? AbortSignal.any([lifetime, opts.signal]) : (lifetime ?? opts?.signal);
		return new Promise((resolve) => {
			if (signal?.aborted) return resolve(undefined);
			const finish = (value?: string) => {
				signal?.removeEventListener("abort", cancel);
				component.dispose?.();
				this.removeExtensionDialog(component);
				resolve(value);
			};
			const cancel = () => finish();
			const component = create(finish);
			signal?.addEventListener("abort", cancel, { once: true });
			this.pushExtensionDialog(component, dialogBlockedStatus(opts?.blockedKind ?? "question", title));
		});
	}

	private showExtensionSelector(
		title: string,
		options: string[],
		opts?: ExtensionUIDialogOptions,
	): Promise<string | undefined> {
		return this.showExtensionPrompt(
			title,
			opts,
			(finish) =>
				new ExtensionSelectorComponent(title, options, finish, finish, {
					tui: this.ui,
					timeout: opts?.timeout,
					onToggleToolsExpanded: () => this.toggleToolOutputExpansion(),
				}),
		);
	}

	/**
	 * Show a confirmation dialog for extensions.
	 */
	private async showExtensionConfirm(
		title: string,
		message: string,
		opts?: ExtensionUIDialogOptions,
	): Promise<boolean> {
		const result = await this.showExtensionSelector(`${title}\n${message}`, ["Yes", "No"], {
			...opts,
			blockedKind: opts?.blockedKind ?? "permission",
		});
		return result === "Yes";
	}

	private async promptForMissingSessionCwd(
		error: MissingSessionCwdError,
	): Promise<MissingSessionCwdChoice | undefined> {
		const options = getMissingSessionCwdOptions(error.issue);
		const label = await this.showExtensionSelector(
			formatMissingSessionCwdPrompt(error.issue),
			options.map((option) => option.label),
		);
		return options.find((option) => option.label === label)?.value;
	}

	/**
	 * Show a text input for extensions.
	 */
	private showExtensionInput(
		title: string,
		placeholder?: string,
		opts?: ExtensionUIDialogOptions,
	): Promise<string | undefined> {
		return this.showExtensionPrompt(
			title,
			opts,
			(finish) =>
				new ExtensionInputComponent(title, placeholder, finish, finish, { tui: this.ui, timeout: opts?.timeout }),
		);
	}

	private showExtensionEditor(title: string, prefill?: string): Promise<string | undefined> {
		return this.showExtensionPrompt(
			title,
			undefined,
			(finish) =>
				new ExtensionEditorComponent(
					this.ui,
					this.keybindings,
					title,
					prefill,
					finish,
					finish,
					undefined,
					this.settingsManager.getExternalEditorCommand(),
				),
		);
	}

	/**
	 * Set a custom editor component from an extension.
	 * Pass undefined to restore the default editor.
	 */
	private setCustomEditorComponent(factory: EditorFactory | undefined): void {
		this.editorComponentFactory = factory;

		// Save text from current editor before switching
		const currentText = this.editor.getExpandedText?.() ?? this.editor.getText();
		const markers = this.editor.atomicMarkers;
		const transferDraft = (next: EditorComponent) => {
			// Both default and extension editors can be reused after this draft is submitted.
			// Leave no undoable attachment markers behind in the editor handing off the draft.
			if (this.draftAttachments && this.editor !== next) this.editor.resetForSubmit?.();
			next.setText(currentText);
			if (markers?.length) next.atomicMarkers = markers;
		};

		// An open extension dialog keeps the editor slot; the new editor is shown when the last dialog closes.
		const dialogOpen = this.extensionDialogs.length > 0;
		if (!dialogOpen) {
			this.disposeActiveSelector();
			this.editorContainer.clear();
		}

		if (factory) {
			// Create the custom editor with tui, theme, and keybindings
			const newEditor = factory(this.ui, getEditorTheme(), this.keybindings);

			// Wire up callbacks from the default editor
			newEditor.onSubmit = this.defaultEditor.onSubmit;
			newEditor.onChange = this.defaultEditor.onChange;

			transferDraft(newEditor);

			// Copy appearance settings if supported
			if (newEditor.borderColor !== undefined) {
				newEditor.borderColor = this.defaultEditor.borderColor;
			}
			if (newEditor.setPaddingX !== undefined) {
				newEditor.setPaddingX(this.defaultEditor.getPaddingX());
			}
			if (newEditor.setAutocompleteMaxVisible !== undefined) {
				newEditor.setAutocompleteMaxVisible(this.defaultEditor.getAutocompleteMaxVisible());
			}

			// Set autocomplete if supported
			if (newEditor.setAutocompleteProvider && this.autocompleteProvider) {
				newEditor.setAutocompleteProvider(this.autocompleteProvider);
			}

			// If extending CustomEditor, copy app-level handlers
			// Use duck typing since instanceof fails across jiti module boundaries
			const customEditor = newEditor as unknown as Record<string, unknown>;
			if ("actionHandlers" in customEditor && customEditor.actionHandlers instanceof Map) {
				if (!customEditor.onEscape) {
					customEditor.onEscape = () => this.defaultEditor.onEscape?.();
				}
				if (!customEditor.onCtrlD) {
					customEditor.onCtrlD = () => this.defaultEditor.onCtrlD?.();
				}
				if (!customEditor.onPasteImage) {
					customEditor.onPasteImage = () => this.defaultEditor.onPasteImage?.();
				}
				if (!customEditor.onExtensionShortcut) {
					customEditor.onExtensionShortcut = (data: string) => this.defaultEditor.onExtensionShortcut?.(data);
				}
				// Copy action handlers (clear, suspend, model switching, etc.)
				for (const [action, handler] of this.defaultEditor.actionHandlers) {
					(customEditor.actionHandlers as Map<string, () => void>).set(action, handler);
				}
			}

			this.editor = newEditor;
		} else {
			transferDraft(this.defaultEditor);
			this.editor = this.defaultEditor;
		}

		if (!dialogOpen) this.editorContainer.addChild(this.editor as Component);
		if (this.activeStatusIndicator) {
			this.statusContainer.clear();
			if (!this.setEditorWorkingStatusIndicator(this.activeStatusIndicator)) {
				this.statusContainer.addChild(this.activeStatusIndicator);
			}
		}
		if (!dialogOpen) this.ui.setFocus(this.editor as Component);
		this.ui.requestRender();
	}

	/**
	 * Show a notification for extensions.
	 */
	private showExtensionNotify(message: string, type?: "info" | "warning" | "error"): void {
		if (type === "error") {
			this.showError(message);
		} else if (type === "warning") {
			this.showWarning(message);
		} else {
			this.showStatus(message);
		}
	}

	/** Show a custom component with keyboard focus. Overlay mode renders on top of existing content. */
	private async showExtensionCustom<T>(
		factory: (
			tui: TUI,
			theme: Theme,
			keybindings: KeybindingsManager,
			done: (result: T) => void,
		) => (Component & { dispose?(): void }) | Promise<Component & { dispose?(): void }>,
		options?: {
			overlay?: boolean;
			overlayOptions?: OverlayOptions | (() => OverlayOptions);
			onHandle?: (handle: OverlayHandle) => void;
			blocked?: BlockedStatus;
		},
	): Promise<T> {
		let savedText: string | undefined;
		const runner = this.session.extensionRunner;
		const signal = runner.uiSignal;
		const { overlay: isOverlay, blocked } = options ?? {};
		signal.throwIfAborted();

		return new Promise((resolve, reject) => {
			let component: ExtensionDialogComponent | undefined;
			let overlayHandle: OverlayHandle | undefined;
			// An overlay stays blocked until its interaction ends, also while setHidden() hides it.
			const overlayStatusSource =
				isOverlay && blocked ? `extension-overlay:${this.nextBlockingOverlayId++}` : undefined;
			let closed = false;
			const disposeComponent = () => {
				try {
					component?.dispose?.();
				} catch {
					/* ignore dispose errors */
				}
			};

			const cleanup = () => {
				closed = true;
				signal.removeEventListener("abort", cancel);
				if (overlayHandle) {
					overlayHandle.hide();
					if (overlayStatusSource) this.programStatus.setBlocked(overlayStatusSource, undefined);
				} else if (component && savedText !== undefined) {
					this.removeExtensionDialog(component);
					if (!signal.aborted) this.editor.setText(savedText);
					this.ui.requestRender();
				}
				disposeComponent();
			};
			const cancel = () => {
				cleanup();
				// Only the extension can supply a value of T.
				reject(signal.reason);
			};
			const close = (result: T) => {
				// Another dialog's dispose() can call done() during the same abort dispatch.
				if (closed || signal.aborted) return;
				cleanup();
				resolve(result);
			};
			signal.addEventListener("abort", cancel, { once: true });

			this.session.workingSessionGate
				.run(async () => {
					// A factory can finish after done() or after its runner retires.
					component = await factory(this.ui, theme, this.keybindings, close);
					if (closed) disposeComponent();
					return component;
				}, signal)
				.then(async (c) => {
					if (closed) return;
					if (isOverlay) {
						// Resolve overlay options - can be static or dynamic function
						const resolveOptions = (): OverlayOptions | undefined => {
							if (options?.overlayOptions) {
								const opts =
									typeof options.overlayOptions === "function"
										? options.overlayOptions()
										: options.overlayOptions;
								return opts;
							}
							// Fallback: use component's width property if available
							const w = (c as { width?: number }).width;
							return w ? { width: w } : undefined;
						};
						// Extension options and focus callbacks can synchronously close the dialog.
						const overlayOptions = resolveOptions();
						const reload = runner.pendingUIReload;
						if (reload) await reload;
						if (closed) return;
						overlayHandle = this.ui.showOverlay(c, overlayOptions);
						if (closed) return overlayHandle.hide();
						if (overlayStatusSource) this.programStatus.setBlocked(overlayStatusSource, blocked);
						// Expose handle to caller for visibility control
						options?.onHandle?.(overlayHandle);
					} else {
						savedText = this.editor.getExpandedText?.() ?? this.editor.getText();
						if (!closed) this.pushExtensionDialog(c, blocked);
					}
				})
				.catch((err) => {
					if (closed) return;
					cleanup();
					reject(err);
				});
		});
	}

	/**
	 * Show an extension error in the UI.
	 */
	private showExtensionError(extensionPath: string, error: string, stack?: string): void {
		const errorMsg = `Extension "${extensionPath}" error: ${error}`;
		const errorText = new ThemedText(() => theme.fg("error", errorMsg), 1, 0);
		const diagnostic = new TranscriptDiagnostic(this.session, this.pendingMessageDiagnostics, errorText);
		if (stack) {
			// Show stack trace in dim color, indented
			const stackLines = stack.split("\n").slice(1); // Skip first line (duplicates error message)
			if (stackLines.length > 0) {
				const renderStack = () => stackLines.map((line) => theme.fg("dim", `  ${line.trim()}`)).join("\n");
				diagnostic.addChild(new ThemedText(renderStack, 1, 0));
			}
		}
		this.chatContainer.addChild(diagnostic);
		this.ui.requestRender();
	}

	// =========================================================================
	// Key Handlers
	// =========================================================================

	private setEscapeOverride(owner: EscapeOverride, handler: () => void): void {
		// Escape goes to the latest still-active operation.
		this.escapeOverrides.delete(owner);
		this.escapeOverrides.set(owner, handler);
	}

	private setupKeyHandlers(): void {
		// Set up handlers on defaultEditor - they use this.editor for text access
		// so they work correctly regardless of which editor is active
		this.defaultEditor.onEscape = () => {
			const override = [...this.escapeOverrides.values()].at(-1);
			if (override) {
				override();
				return;
			}
			if (this.session.isStreaming || [...this.editorSubmissions].some(({ kind }) => kind === "pending")) {
				this.restoreQueuedMessagesToEditor({ abort: true });
			} else if (this.session.isBashRunning) {
				this.session.abortBash();
			} else if (this.isBashMode) {
				this.editor.setText("");
				this.isBashMode = false;
				this.updateEditorBorderColor();
			} else if (!this.editor.getText().trim()) {
				// Double-escape with empty editor triggers /tree, /fork, or nothing based on setting
				const action = this.settingsManager.getDoubleEscapeAction();
				if (action !== "none") {
					const now = Date.now();
					if (now - this.lastEscapeTime < 500) {
						if (action === "tree") {
							this.showTreeSelector();
						} else {
							this.showUserMessageSelector();
						}
						this.lastEscapeTime = 0;
					} else {
						this.lastEscapeTime = now;
					}
				}
			}
		};

		// Register app action handlers
		this.defaultEditor.onAction("app.clear", () => this.handleCtrlC());
		this.defaultEditor.onCtrlD = () => this.handleCtrlD();
		this.defaultEditor.onAction("app.suspend", () => this.handleCtrlZ());
		this.defaultEditor.onAction("app.thinking.cycle", () => this.cycleThinkingLevel());
		this.defaultEditor.onAction("app.model.cycleForward", () => this.cycleModel("forward"));
		this.defaultEditor.onAction("app.model.cycleBackward", () => this.cycleModel("backward"));

		// Global debug handler on TUI (works regardless of focus)
		this.ui.onDebug = () => this.handleDebugCommand();
		this.defaultEditor.onAction("app.model.select", () => this.showModelSelector());
		this.defaultEditor.onAction("app.tools.expand", () => this.toggleToolOutputExpansion());
		this.defaultEditor.onAction("app.thinking.toggle", () => this.toggleThinkingBlockVisibility());
		this.defaultEditor.onAction("app.editor.external", () => void this.handleOpenExternalEditor());
		this.defaultEditor.onAction(
			"app.message.copy",
			() => void this.handleCopyCommand({ flashConfirmation: true, preferSelection: true }),
		);
		const followUp = this.asWorkingSessionActivity(() => this.handleFollowUp());
		this.defaultEditor.onAction("app.message.followUp", () => void followUp());
		this.defaultEditor.onAction("app.message.dequeue", () => this.handleDequeue());
		this.defaultEditor.onAction("app.session.new", () => this.handleClearCommand());
		this.defaultEditor.onAction("app.session.tree", () => this.showTreeSelector());
		this.defaultEditor.onAction("app.session.fork", () => this.showUserMessageSelector());
		this.defaultEditor.onAction("app.session.resume", () => this.showSessionSelector());

		let hasPrompt = false;
		this.defaultEditor.onChange = (text: string) => {
			// Retire removed markers so retyping their labels cannot resurrect an attachment.
			// The editor restores the previous live set alongside the text on undo.
			const markers = this.editor.atomicMarkers;
			if (markers?.length && markers.some((marker) => !text.includes(marker))) {
				this.editor.atomicMarkers = markers.filter((marker) => text.includes(marker));
			}
			if (text.length > 0) {
				InteractiveMode.cancelEmptySessionResumeHint(this);
			}
			const wasBashMode = this.isBashMode;
			const trimmed = text.trimStart();
			this.isBashMode = trimmed.startsWith("!");
			const prompt = trimmed !== "" && !this.isBashMode && !trimmed.startsWith("/");
			if (prompt && !hasPrompt && this.session.isIdle) void this.session.prewarmForInput();
			hasPrompt = prompt;
			if (wasBashMode !== this.isBashMode) {
				this.updateEditorBorderColor();
			}
		};

		// Handle clipboard paste (triggered on Ctrl+V). Copied files use their original paths,
		// images are attached via temporary files, and plain text is the final fallback.
		this.defaultEditor.onPasteImage = () => {
			void this.handleClipboardPaste();
		};
	}

	private async handleRightClickPaste(): Promise<void> {
		return this.session.workingSessionGate.run(() => this._handleRightClickPaste());
	}

	private async _handleRightClickPaste(): Promise<void> {
		const target = this.renderer.getFocusedComponent();
		const handleInput = target?.handleInput;
		if (!target || !handleInput) return;
		try {
			const text = await readClipboardText();
			if (!text || this.renderer.getFocusedComponent() !== target) return;
			handleInput.call(target, `\x1b[200~${text}\x1b[201~`);
			this.ui.requestRender();
		} catch {
			// Silently ignore clipboard errors (may not have permission, etc.)
		}
	}

	private async handleClipboardPaste(): Promise<void> {
		return this.session.workingSessionGate.run(() => this._handleClipboardPaste());
	}

	private async _handleClipboardPaste(): Promise<void> {
		try {
			const filePaths = await readClipboardFilePaths();
			if (filePaths) {
				if (filePaths.some((filePath) => /\p{Cc}/u.test(filePath))) {
					throw new Error("Clipboard file path contains control characters");
				}
				const paths = this.isBashMode ? filePaths.map(quoteIfNeeded).join(" ") : filePaths.join("\n");
				const cursor = this.editor.getCursor?.();
				const currentLine = cursor ? (this.editor.getText().split("\n")[cursor.line] ?? "") : "";
				const characterBeforeCursor = cursor && cursor.col > 0 ? currentLine[cursor.col - 1] : "";
				const characterAfterCursor = cursor ? currentLine[cursor.col] : "";
				const leadingSpace = characterBeforeCursor && !/\s/.test(characterBeforeCursor) ? " " : "";
				const trailingSpace = characterAfterCursor && !/\s/.test(characterAfterCursor) ? " " : "";
				this.editor.insertTextAtCursor?.(`${leadingSpace}${paths}${trailingSpace}`);
				this.ui.requestRender();
				return;
			}

			const image = await readClipboardImage();
			if (image) {
				const tmpDir = os.tmpdir();
				const ext = extensionForImageMimeType(image.mimeType) ?? "png";
				const fileName = `pi-clipboard-${crypto.randomUUID()}.${ext}`;
				const filePath = path.join(tmpDir, fileName);
				fs.writeFileSync(filePath, Buffer.from(image.bytes));

				this.editor.insertTextAtCursor?.(filePath);
				this.ui.requestRender();
				return;
			}

			const text = await readClipboardText();
			if (text) {
				this.editor.insertTextAtCursor?.(text);
				this.ui.requestRender();
			}
		} catch (error) {
			this.showError(`Failed to paste from clipboard: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	private handleStartupSubmit(text: string): void {
		InteractiveMode.cancelEmptySessionResumeHint(this);
		this.editor.setText(text);
		this.showStatus("Startup is still in progress");
	}

	/**
	 * Makes an inline UI callback run as working-session activity. The gate is read on each call,
	 * because replacing the session replaces the gate.
	 */
	private asWorkingSessionActivity<Args extends unknown[], Result>(
		callback: (...args: Args) => Promise<Result>,
	): (...args: Args) => Promise<Result> {
		return (...args) => this.session.workingSessionGate.run(() => callback(...args));
	}

	// A custom editor can request quit synchronously. The command itself may wait for user input.
	private setSessionEditorText(text: string): boolean {
		const owner = this.session.workingSessionGate.lifecycle.acquire();
		if (!owner) return false;
		try {
			this.editor.setText(text);
			return true;
		} finally {
			owner.release();
		}
	}

	private async runSlashCommand(input: string): Promise<SlashCommandResult> {
		const text = input.trim();
		const session = this.session;
		try {
			return await session.workingSessionGate.run(async () => {
				session.workingSessionGate.admitTurn(session.extensionRunner);
				InteractiveMode.cancelEmptySessionResumeHint(this);
				return (
					this.dispatchBuiltinSlashCommand(text, "extension") ??
					session.runPromptCommand(text, { origin: { kind: "extension" } })
				);
			});
		} catch {
			return { kind: "rejected", detail: "Command unavailable in this session." };
		}
	}

	private dispatchBuiltinSlashCommand(
		text: string,
		source: "editor" | "extension",
	): SlashCommandResult | Promise<SlashCommandResult> | undefined {
		const handled = { kind: "handled" } as const;
		const clearSubmittedEditor = () => {
			if (source === "editor") this.editor.setText("");
			return handled;
		};
		const transition = async (action: () => Promise<void>): Promise<SlashCommandResult> => {
			if (source === "editor" && !this.setSessionEditorText("")) return { kind: "rejected" };
			await action();
			return handled;
		};
		const select = (open: () => void): SlashCommandResult => {
			// Some selectors have no choices and show a status instead.
			const previous = this.activeSelectorToken;
			open();
			clearSubmittedEditor();
			return this.activeSelectorToken !== previous ? { kind: "interactive" } : handled;
		};
		const compactViewCommand = text.match(/^\/(?:compact-view|cv)(?=\s|$)/);
		if (compactViewCommand) {
			const action = text.slice(compactViewCommand[0].length).trim();
			clearSubmittedEditor();
			if (!action) {
				this.setCompactView(this.compactView === false ? true : this.compactView === true ? "hybrid" : false);
				return { kind: "applied" };
			}
			if (action !== "on" && action !== "off" && action !== "hybrid" && action !== "toggle") {
				const detail = "Usage: /compact-view [on|off|hybrid|toggle]";
				this.showWarning(detail);
				return { kind: "rejected", detail };
			}
			this.setCompactView(
				action === "hybrid" ? "hybrid" : action === "toggle" ? !this.compactView : action === "on",
			);
			return { kind: "applied" };
		}
		if (text === "/settings") {
			return select(() => this.showSettingsSelector());
		}
		if (text === "/scoped-models") {
			clearSubmittedEditor();
			this.showModelsSelector();
			return { kind: "interactive" };
		}
		if (text === "/model" || text.startsWith("/model ")) {
			const searchTerm = text.startsWith("/model ") ? text.slice(7).trim() : undefined;
			clearSubmittedEditor();
			return this.handleModelCommand(searchTerm);
		}
		if (text === "/thinking" || text.startsWith("/thinking ")) {
			const searchTerm = text.startsWith("/thinking ") ? text.slice(10).trim() : undefined;
			clearSubmittedEditor();
			return this.handleThinkingCommand(searchTerm);
		}
		if (text === "/export" || text.startsWith("/export ")) {
			return this.handleExportCommand(text).then(clearSubmittedEditor);
		}
		if (text === "/import" || text.startsWith("/import ")) {
			return transition(() => this.handleImportCommand(text));
		}
		if (text === "/share") {
			return this.handleShareCommand().then(clearSubmittedEditor);
		}
		if (text === "/bug" || text.startsWith("/bug ")) {
			const hint = text.slice("/bug".length).trim();
			clearSubmittedEditor();
			return this.handleBugCommand(hint ? hint : undefined).then(() => handled);
		}
		if (text === "/copy") {
			return this.handleCopyCommand().then(clearSubmittedEditor);
		}
		if (text === "/name" || text.startsWith("/name ")) {
			this.handleNameCommand(text);
			return clearSubmittedEditor();
		}
		if (text === "/session") {
			clearSubmittedEditor();
			return this.handleSessionCommand().then(() => handled);
		}
		if (text === "/changelog") {
			this.handleChangelogCommand();
			return clearSubmittedEditor();
		}
		if (text === "/hotkeys") {
			this.handleHotkeysCommand();
			return clearSubmittedEditor();
		}
		if (text === "/fork") {
			return select(() => this.showUserMessageSelector());
		}
		if (text === "/clone") {
			return transition(() => this.handleCloneCommand(source));
		}
		if (text === "/tree") {
			return select(() => this.showTreeSelector());
		}
		if (text === "/trust") {
			return select(() => this.showTrustSelector());
		}
		if (text === "/login" || text.startsWith("/login ")) {
			const providerRef = text.startsWith("/login ") ? text.slice(7).trim() : undefined;
			clearSubmittedEditor();
			return this.handleLoginCommand(providerRef, source);
		}
		if (text === "/logout") {
			const result = this.showOAuthSelector("logout");
			clearSubmittedEditor();
			return result;
		}
		if (text === "/new") {
			return transition(() => this.handleClearCommand());
		}
		if (text === "/compact" || text.startsWith("/compact ")) {
			const customInstructions = text.startsWith("/compact ") ? text.slice(9).trim() : undefined;
			return transition(() => this.handleCompactCommand(customInstructions));
		}
		if (text === "/reload") {
			return transition(() => this.handleReloadCommand());
		}
		if (text === "/debug") {
			this.handleDebugCommand();
			return clearSubmittedEditor();
		}
		if (text === "/arminsayshi") {
			this.handleArminSaysHi();
			return clearSubmittedEditor();
		}
		if (RADIUS_INTRO_ENABLED && text === "/radius") {
			this.playRadius();
			return clearSubmittedEditor();
		}
		if (text === "/dementedelves") {
			this.handleDementedDelves();
			return clearSubmittedEditor();
		}
		if (text === "/resume") {
			return select(() => this.showSessionSelector());
		}
		if (text === "/quit") {
			clearSubmittedEditor();
			return this.shutdown().then(() => handled);
		}
		return undefined;
	}

	private setupEditorSubmitHandler(): void {
		const submit = this.asWorkingSessionActivity(async (text: string, markers?: readonly string[]) => {
			InteractiveMode.cancelEmptySessionResumeHint(this);
			text = text.trim();
			if (!text) return;

			if (text.startsWith("/")) {
				const builtin = this.dispatchBuiltinSlashCommand(text, "editor");
				if (builtin) {
					await builtin;
					return;
				}
			}

			// Handle bash command (! for normal, !! for excluded from context)
			if (text.startsWith("!")) {
				const isExcluded = text.startsWith("!!");
				const command = isExcluded ? text.slice(2).trim() : text.slice(1).trim();
				if (command) {
					if (this.session.isBashRunning) {
						this.showWarning(
							`A bash command is already running. Press ${keyText("app.interrupt")} to cancel it first.`,
						);
						this.editor.setText(text);
						return;
					}
					this.editor.addToHistory?.(text);
					await this.handleBashCommand(command, isExcluded);
					this.isBashMode = false;
					this.updateEditorBorderColor();
					return;
				}
			}

			const prompt = this.takeDraft(text, markers);
			if (this.session.isStreaming || this.session.isCompacting) {
				await this.submitActiveEditorDraft({ ...prompt, mode: "steer", origin: { kind: "human" } });
				return;
			}

			// Normal message submission
			// First, move any pending bash components to chat
			this.flushPendingBashComponents();

			if (this.restoredInputPaused && this.compactionQueuedMessages.length) await this.flushCompactionQueue();
			this.restoredInputPaused = false;
			this.pendingUserInputs.push({ ...prompt, origin: HUMAN_ORIGIN });
			if (this.onInputCallback) this.onInputCallback(this.pendingUserInputs.shift()!);
			this.editor.addToHistory?.(prompt.text);
		});
		this.defaultEditor.onSubmit = (text, markers) =>
			submit(text, markers).catch((error: unknown) =>
				this.showError(error instanceof Error ? error.message : String(error)),
			);
	}

	private subscribeToAgent(): void {
		const unsubscribeEvents = this.session.subscribe(async (event) => {
			await this.handleEvent(event);
		});
		const unsubscribeProgress = this.session.subscribePromptProgress?.((progress) => {
			if (this.turnHasAssistantDelta) return;
			this.prefillProgressMessage = formatPromptProgressMessage(progress);
			if (this.activeStatusIndicator?.kind === "working") {
				this.activeStatusIndicator.setMessage(this.getEffectiveWorkingMessage());
			}
		});
		this.unsubscribe = () => {
			unsubscribeEvents();
			unsubscribeProgress?.();
		};
	}

	private async handleEvent(event: AgentSessionEvent): Promise<void> {
		if (!this.isInitialized) {
			await this.init();
		}

		// Stream deltas change the transcript. Footer usage comes from committed session entries.
		if (event.type !== "message_update") this.footer.invalidate();
		this.programStatus.handleEvent(event);
		// The session file, and with it the resume command, appears when the first prompt is written, which
		// happens after its message_end reaches listeners. The reply's message_start or the run's end sees it.
		if (event.type === "message_start" || event.type === "agent_settled") this.programResume?.reportIfNone();
		if (event.type === "agent_start" || event.type === "message_start") {
			InteractiveMode.cancelEmptySessionResumeHint(this);
		}

		switch (event.type) {
			case "agent_start":
				disposePendingTools(this.pendingTools);
				// Restore main escape handler if retry handler is still active
				// (retry success event fires later, but we need main handler now)
				this.escapeOverrides.delete("retry");
				break;

			case "turn_start":
				this.prefillProgressMessage = undefined;
				this.turnHasAssistantDelta = false;
				if (this.settingsManager.getShowTerminalProgress()) {
					this.ui.terminal.setProgress(true);
				}
				if (this.workingVisible) {
					if (this.activeStatusIndicator?.kind !== "working") {
						this.showWorkingStatusIndicator();
					} else {
						this.activeStatusIndicator.setMessage(this.getEffectiveWorkingMessage());
					}
				} else {
					this.clearStatusIndicator();
				}
				this.ui.requestRender();
				break;

			case "queue_update":
				this.updatePendingMessagesDisplay();
				this.ui.requestRender();
				break;

			case "entry_appended":
				if (event.entry.type === "custom") {
					this.addCustomEntryToChat(event.entry);
					this.ui.requestRender();
				} else if (event.entry.type === "usage") {
					// Every usage entry changes the footer's totals; only cache warming has a transcript notice.
					if (event.entry.kind === "cache_warm") this.addCacheWarmingUsage(event.entry);
					this.ui.requestRender();
				} else if (event.entry.type === "custom_message" && event.entry.display) {
					this.addMessageToChat(
						createCustomMessage(
							event.entry.customType,
							event.entry.content,
							event.entry.display,
							event.entry.details,
							event.entry.timestamp,
						),
					);
					this.ui.requestRender();
				} else if (event.entry.type === "compaction") {
					this.appendCompactionToChat(event.entry);
					this.ui.requestRender();
				}
				break;

			case "session_info_changed":
				this.updateTerminalTitle();
				this.footer.invalidate();
				this.ui.requestRender();
				break;

			case "persistent_changed":
			case "thinking_level_changed":
				this.footer.invalidate();
				this.updateEditorBorderColor();
				break;

			case "message_start":
				if (
					event.message.role === "user" ||
					event.message.role === "assistant" ||
					event.message.role === "custom"
				) {
					this.pendingMessageDiagnostics = [];
				}
				if (event.message.role === "custom") {
					this.addMessageToChat(event.message);
					this.ui.requestRender();
				} else if (event.message.role === "user") {
					this.addMessageToChat(event.message);
					this.updatePendingMessagesDisplay();
					this.ui.requestRender();
				} else if (event.message.role === "assistant") {
					this.lastFailedTurnComponents = [];
					this.streamingComponent = new AssistantMessageComponent(
						undefined,
						this.hideThinkingBlock,
						this.getMarkdownThemeWithSettings(),
						this.hiddenThinkingLabel,
						this.outputPad,
						this.getMarkdownTransformers(),
						undefined,
						undefined,
						!!this.compactView,
						this.getMessageImageOptions(),
						this.session.extensionRunner.getMarkdownRenderDecorators(),
						this.isHiddenTool,
					);
					this.streamingMessage = event.message;
					this.chatContainer.addChild(this.streamingComponent);
					this.streamingComponent.updateContent(this.streamingMessage, true);
					this.ui.requestRender();
				}
				break;

			case "message_update":
				if (event.message.role === "assistant" && !this.turnHasAssistantDelta) {
					this.turnHasAssistantDelta = true;
					if (this.prefillProgressMessage !== undefined) {
						this.prefillProgressMessage = undefined;
						if (this.activeStatusIndicator?.kind === "working") {
							this.activeStatusIndicator.setMessage(this.getEffectiveWorkingMessage());
						}
					}
				}
				if (this.streamingComponent && event.message.role === "assistant") {
					this.streamingMessage = event.message;
					this.streamingComponent.updateContent(this.streamingMessage, true);

					for (const content of this.streamingMessage.content) {
						if (content.type === "toolCall") {
							if (!this.pendingTools.has(content.id)) {
								const definition = this.getRegisteredToolDefinition(content.name);
								if (isHiddenTranscriptTool(content.name, definition)) continue;
								const component = new ToolExecutionComponent(
									content.name,
									content.id,
									content.arguments,
									{
										showImages: this.settingsManager.getShowImages(),
										imageWidthCells: this.settingsManager.getImageWidthCells(),
										compactView: !!this.compactView,
										outputPad: this.outputPad,
									},
									definition,
									this.ui,
									this.sessionManager.getCwd(),
								);
								component.setExpanded(this.toolOutputExpanded);
								this.chatContainer.addChild(component);
								this.pendingTools.set(content.id, component);
							} else {
								const component = this.pendingTools.get(content.id);
								if (component) {
									component.updateArgs(content.arguments);
								}
							}
						}
					}
					this.ui.requestRender();
				}
				break;

			case "message_end": {
				const diagnostics = this.pendingMessageDiagnostics;
				this.pendingMessageDiagnostics = undefined;
				if (diagnostics?.length) {
					// The row is already visible, but AgentSession saves it synchronously just after
					// dispatching message_end. Bind errors from its hooks to that save, not the prior turn.
					const session = this.session;
					queueMicrotask(() => {
						const id = session.getMessageEntryId(event.message);
						if (!id) return;
						for (const diagnostic of diagnostics) diagnostic.afterId = id;
					});
				}
				if (event.message.role === "user") {
					this.updatePendingMessagesDisplay();
					this.ui.requestRender();
					break;
				}
				// The session saves the result right after this event; from then on, history renders the row.
				if (event.message.role === "toolResult") this.pendingTools.delete(event.message.toolCallId);
				if (this.streamingComponent && event.message.role === "assistant") {
					this.streamingMessage = event.message;
					let errorMessage: string | undefined;
					if (this.streamingMessage.stopReason === "aborted") {
						const retryAttempt = this.session.retryAttempt;
						errorMessage =
							retryAttempt > 0
								? `Aborted after ${retryAttempt} retry attempt${retryAttempt > 1 ? "s" : ""}`
								: "Operation aborted";
						this.streamingMessage.errorMessage = errorMessage;
					}
					this.streamingComponent.updateContent(this.streamingMessage, false);

					if (this.streamingMessage.stopReason === "aborted" || this.streamingMessage.stopReason === "error") {
						if (!errorMessage) {
							errorMessage = this.streamingMessage.errorMessage || "Error";
						}
						for (const [, component] of this.pendingTools.entries()) {
							component.updateResult({
								content: [{ type: "text", text: errorMessage }],
								isError: true,
							});
						}
						this.lastFailedTurnComponents =
							this.streamingMessage.stopReason === "error"
								? [this.streamingComponent, ...this.pendingTools.values()]
								: [];
						disposePendingTools(this.pendingTools);
						this.maybeSuggestBugReport(this.streamingMessage);
					} else {
						this.lastFailedTurnComponents =
							this.streamingMessage.stopReason === "length"
								? [this.streamingComponent, ...this.pendingTools.values()]
								: [];
						// Args are now complete - trigger diff computation for edit tools
						const survivingToolCallIds = new Set(
							this.streamingMessage.content
								.filter((block) => block.type === "toolCall")
								.map((block) => block.id),
						);
						for (const [toolCallId, component] of [...this.pendingTools.entries()]) {
							if (!survivingToolCallIds.has(toolCallId)) {
								component.dispose();
								this.chatContainer.removeChild(component);
								this.pendingTools.delete(toolCallId);
								continue;
							}
							component.setArgsComplete();
						}
						this.maybeShowThinkingDropNotice(this.streamingMessage);
						this.maybeShowCacheMissNotice(this.streamingMessage);
					}
					this.streamingComponent = undefined;
					this.streamingMessage = undefined;
					this.footer.invalidate();
				}
				this.ui.requestRender();
				break;
			}

			case "bash_execution_update":
				// The bash execution callback handles TUI output rendering.
				break;

			case "tool_execution_start": {
				// Nested calls (from codemode scripts) are shown inside their parent's row.
				if (event.parentToolCallId) break;
				let component = this.pendingTools.get(event.toolCallId);
				if (!component) {
					const definition = this.getRegisteredToolDefinition(event.toolName);
					if (isHiddenTranscriptTool(event.toolName, definition)) break;
					component = new ToolExecutionComponent(
						event.toolName,
						event.toolCallId,
						event.args,
						{
							showImages: this.settingsManager.getShowImages(),
							imageWidthCells: this.settingsManager.getImageWidthCells(),
							compactView: !!this.compactView,
							outputPad: this.outputPad,
						},
						definition,
						this.ui,
						this.sessionManager.getCwd(),
					);
					component.setExpanded(this.toolOutputExpanded);
					this.chatContainer.addChild(component);
					this.pendingTools.set(event.toolCallId, component);
				}
				component.markExecutionStarted();
				this.ui.requestRender();
				break;
			}

			case "tool_execution_update": {
				const component = this.pendingTools.get(event.toolCallId);
				if (component) {
					component.updateResult({ ...event.partialResult, isError: false }, true);
					this.ui.requestRender();
				}
				break;
			}

			case "tool_execution_end": {
				if (event.isError) this.maybeShowInstallChangeWarning();
				const component = this.pendingTools.get(event.toolCallId);
				if (component) {
					// Keep the row in pendingTools until its result is saved; parallel rounds save results at their end.
					component.updateResult({ ...event.result, isError: event.isError, durationMs: event.durationMs });
					this.ui.requestRender();
				}
				break;
			}

			case "agent_end":
				if (this.settingsManager.getShowTerminalProgress()) {
					this.ui.terminal.setProgress(false);
				}
				this.clearStatusIndicator("working");
				this.pendingMessageDiagnostics = undefined;
				if (this.streamingComponent) {
					this.chatContainer.removeChild(this.streamingComponent);
					this.streamingComponent = undefined;
					this.streamingMessage = undefined;
				}
				disposePendingTools(this.pendingTools);

				this.ui.requestRender();
				break;

			case "agent_settled":
				this.prefillProgressMessage = undefined;
				this.turnHasAssistantDelta = false;
				// The session records deferred user bash results when the run settles; show them there too.
				this.flushPendingBashComponents();
				this.ui.requestRender();
				await this.checkShutdownRequested();
				break;

			case "compaction_start": {
				if (event.reason === "manual" && this.compactionQueuedMessages.length > 0) {
					// An older editor buffer (including one from restore) stays ahead of later
					// input. Only the session drains it during manual compaction.
					const prompts = this.compactionQueuedMessages;
					this.compactionQueuedMessages = [];
					this.session.adoptManualCompactionPrompts(prompts);
				}
				if (this.settingsManager.getShowTerminalProgress()) {
					this.ui.terminal.setProgress(true);
				}
				// Keep editor active; submissions are queued during compaction.
				this.setEscapeOverride("compaction", () => this.session.abortCompaction());
				const colorFn = isEmbeddedStatus(this.editor)
					? (text: string) =>
							(this.editor.borderColor ?? theme.getThinkingBorderColor(this.session.thinkingLevel || "off"))(
								text,
							)
					: undefined;
				this.showStatusIndicator(new CompactionStatusIndicator(this.ui, event.reason, colorFn));
				this.ui.requestRender();
				break;
			}

			case "compaction_end": {
				if (event.aborted) this.options?.managedRestart?.interrupt();
				if (this.settingsManager.getShowTerminalProgress()) {
					this.ui.terminal.setProgress(false);
				}
				this.escapeOverrides.delete("compaction");
				this.clearStatusIndicator("compaction");
				if (event.aborted) {
					if (event.reason === "manual") {
						this.showError("Compaction cancelled");
					} else {
						this.showStatus("Auto-compaction cancelled");
					}
				} else if (event.errorMessage) {
					if (event.reason === "manual") {
						this.showError(event.errorMessage);
					} else {
						const errorMessage = event.errorMessage;
						this.chatContainer.addChild(
							new TranscriptDiagnostic(
								this.session,
								this.pendingMessageDiagnostics,
								new Spacer(1),
								new ThemedText(() => theme.fg("error", errorMessage), 1, 0),
							),
						);
					}
				}
				if (event.willRetry && this.lastFailedTurnComponents.length > 0) {
					for (const component of this.lastFailedTurnComponents) {
						this.chatContainer.removeChild(component);
					}
					this.lastFailedTurnComponents = [];
				}
				void this.flushCompactionQueue({ willRetry: event.willRetry });
				this.ui.requestRender();
				break;
			}

			case "auto_retry_start": {
				this.prefillProgressMessage = undefined;
				this.turnHasAssistantDelta = false;
				for (const component of this.activeRetryErrorComponents) {
					this.chatContainer.removeChild(component);
				}
				this.activeRetryErrorComponents = this.lastFailedTurnComponents;
				this.lastFailedTurnComponents = [];
				// Set up escape to abort retry
				this.setEscapeOverride("retry", () => this.session.abortRetry());
				this.showStatusIndicator(
					new RetryStatusIndicator(this.ui, event.attempt, event.maxAttempts, event.delayMs),
				);
				this.ui.requestRender();
				break;
			}

			case "auto_retry_end": {
				if (!event.success) this.options?.managedRestart?.interrupt("automatic retry failed or was cancelled.");
				// Restore escape handler
				this.escapeOverrides.delete("retry");
				this.clearStatusIndicator("retry");
				if (event.success || this.lastFailedTurnComponents.length > 0) {
					for (const component of this.activeRetryErrorComponents) {
						this.chatContainer.removeChild(component);
					}
				}
				this.activeRetryErrorComponents = [];
				if (event.success) {
					this.lastFailedTurnComponents = [];
				}
				// Show error only on final failure (success shows normal response)
				if (!event.success) {
					this.showError(`Retry failed after ${event.attempt} attempts: ${event.finalError || "Unknown error"}`);
				}
				this.ui.requestRender();
				break;
			}

			case "summarization_retry_scheduled": {
				this.showError(event.errorMessage);
				this.showStatusIndicator(
					new RetryStatusIndicator(this.ui, event.attempt, event.maxAttempts, event.delayMs),
				);
				this.ui.requestRender();
				break;
			}

			case "summarization_retry_attempt_start": {
				this.clearStatusIndicator("retry");
				if (event.source === "branchSummary") {
					this.showStatusIndicator(new BranchSummaryStatusIndicator(this.ui));
				} else {
					const colorFn = isEmbeddedStatus(this.editor)
						? (text: string) =>
								(this.editor.borderColor ?? theme.getThinkingBorderColor(this.session.thinkingLevel || "off"))(
									text,
								)
						: undefined;
					this.showStatusIndicator(new CompactionStatusIndicator(this.ui, event.reason, colorFn));
				}
				this.ui.requestRender();
				break;
			}

			case "summarization_retry_finished": {
				this.clearStatusIndicator("retry");
				this.ui.requestRender();
				break;
			}
		}
	}

	/** Extract text content from a user message */
	private getUserMessageText(message: Message): string {
		if (message.role !== "user") return "";
		const textBlocks =
			typeof message.content === "string"
				? [{ type: "text", text: message.content }]
				: message.content.filter((c: { type: string }) => c.type === "text");
		return textBlocks.map((c) => (c as { text: string }).text).join("");
	}

	/** A skill renders its own card; only the accompanying user text gets a prompt marker. */
	private userMessageParts(message: Message) {
		const text = this.getUserMessageText(message);
		const skill = parseSkillBlock(text);
		return { skill, prompt: skill ? (skill.userMessage ?? "") : text };
	}

	/** Extract only real attachments, never path references from the prompt. */
	private getUserMessageAttachments(message: Message): MediaContent[] {
		if (message.role !== "user" || typeof message.content === "string") return [];
		return message.content.filter((part) => part.type !== "text");
	}

	private getMessageImageOptions() {
		return {
			cwd: this.sessionManager.getCwd(),
			showImages: this.settingsManager.getShowImages(),
			imageWidthCells: this.settingsManager.getImageWidthCells(),
			onImageLoaded: () => this.ui.requestRender(),
			deferFileLoad: () => this.renderer instanceof TuiAltScreen,
		};
	}

	/** Show a managed-tool status update in the chat. */
	private showManagedToolStatus(status: ToolStatus): void {
		if (!this.managedToolStatusStarted) {
			this.chatContainer.addChild(new Spacer(1));
			this.managedToolStatusStarted = true;
		}
		const message = status.type === "warning" ? `Warning: ${status.message}` : status.message;
		const color = status.type === "warning" ? "warning" : "dim";
		addChatActivity(this.chatContainer, new ThemedText(() => theme.fg(color, message), 1, 0));
		this.lastStatusSpacer = undefined;
		this.lastStatusText = undefined;
		this.ui.requestRender();
	}

	/**
	 * Show a status message in the chat.
	 *
	 * If multiple status messages are emitted back-to-back (without anything else being added to the chat),
	 * we update the previous status line instead of appending new ones to avoid log spam.
	 */
	private showStatus(message: string): void {
		const children = this.chatContainer.children;
		const last = children.length > 0 ? children[children.length - 1] : undefined;
		const secondLast = children.length > 1 ? children[children.length - 2] : undefined;

		if (last && secondLast && last === this.lastStatusText && secondLast === this.lastStatusSpacer) {
			this.lastStatusMessage.text = message;
			this.lastStatusText.invalidate();
			this.ui.requestRender();
			return;
		}

		const spacer = new Spacer(1);
		const status = { text: message };
		this.lastStatusMessage = status;
		const text = new ThemedText(() => theme.fg("dim", status.text), 1, 0);
		this.chatContainer.addChild(spacer);
		addChatActivity(this.chatContainer, text);
		this.lastStatusSpacer = spacer;
		this.lastStatusText = text;
		this.ui.requestRender();
	}

	private markRendererEntryExposed(entry: SessionEntry | undefined): void {
		if (!entry) return;
		this.sessionManager.markEntryExposed(entry);
		markHydratedJournalMediaExposed(entry);
	}

	private addCustomEntryToChat(entry: Extract<SessionEntry, { type: "custom" }>): void {
		const renderer = this.session.extensionRunner.getEntryRenderer(entry.customType);
		if (!renderer) {
			return;
		}
		this.markRendererEntryExposed(entry);
		const component = new CustomEntryComponent(entry, renderer, this.outputPad, !!this.compactView);
		component.setExpanded(this.toolOutputExpanded);
		if (!component.hasContent()) {
			return;
		}

		if (this.streamingComponent) {
			const streamingIndex = this.chatContainer.children.indexOf(this.streamingComponent);
			if (streamingIndex >= 0) {
				this.chatContainer.children.splice(streamingIndex, 0, component);
				return;
			}
		}

		this.chatContainer.addChild(component);
	}

	private addMessageToChat(
		message: AgentMessage,
		options?: { messageId?: string; timestamp?: string; entry?: SessionEntry; transcriptExit?: boolean },
	): void {
		const renderer =
			message.role === "custom" && message.display
				? this.session.extensionRunner.getMessageRenderer(message.customType)
				: undefined;
		if (
			options?.transcriptExit &&
			options.entry &&
			(message.role === "user" || (message.role === "custom" && message.display))
		) {
			const inlineImages = getCapabilities().images !== null && this.settingsManager.getShowImages();
			const needsImageData =
				renderer !== undefined ||
				(inlineImages && (message.role === "user" || !this.compactView || this.toolOutputExpanded));
			message = transcriptExitMessage(message, options.entry, needsImageData);
		}
		if (renderer) this.markRendererEntryExposed(options?.entry);
		switch (message.role) {
			case "bashExecution": {
				const component = new BashExecutionComponent(
					message.command,
					this.ui,
					message.excludeFromContext,
					this.outputPad,
					!!this.compactView,
				);
				component.setExpanded(this.toolOutputExpanded);
				if (message.output) {
					component.appendOutput(message.output);
				}
				component.setComplete(
					message.exitCode,
					message.cancelled,
					message.truncated ? ({ truncated: true } as TruncationResult) : undefined,
					message.fullOutputPath,
					message.fullOutputError,
				);
				component.setExpanded(this.toolOutputExpanded);
				this.chatContainer.addChild(component);
				break;
			}
			case "custom": {
				if (message.display) {
					const component = new CustomMessageComponent(
						message,
						renderer,
						this.getMarkdownThemeWithSettings(),
						this.outputPad,
						this.getMarkdownTransformers(),
						options?.messageId,
						options?.timestamp,
						!!this.compactView,
						this.settingsManager.getShowImages(),
						this.settingsManager.getImageWidthCells(),
					);
					component.setExpanded(this.toolOutputExpanded);
					this.chatContainer.addChild(component);
				}
				break;
			}
			case "compactionSummary": {
				const component = new CompactionSummaryMessageComponent(
					message,
					this.getMarkdownThemeWithSettings(),
					this.outputPad,
					this.getMarkdownTransformers(),
					options?.messageId,
					options?.timestamp,
					!!this.compactView,
				);
				component.setExpanded(this.toolOutputExpanded);
				this.chatContainer.addChild(new ConditionalSpacer(() => !this.compactView || component.isExpanded()));
				this.chatContainer.addChild(component);
				break;
			}
			case "branchSummary": {
				const component = new BranchSummaryMessageComponent(
					message,
					this.getMarkdownThemeWithSettings(),
					this.outputPad,
					this.getMarkdownTransformers(),
					options?.messageId,
					options?.timestamp,
					!!this.compactView,
				);
				component.setExpanded(this.toolOutputExpanded);
				this.chatContainer.addChild(new ConditionalSpacer(() => !this.compactView || component.isExpanded()));
				this.chatContainer.addChild(component);
				break;
			}
			case "system":
				break;
			case "user": {
				const { skill, prompt } = this.userMessageParts(message);
				const attachments = this.getUserMessageAttachments(message);
				if (skill || prompt || attachments.length > 0) {
					if (this.chatContainer.children.length > 0) {
						this.chatContainer.addChild(new Spacer(1));
					}
					if (skill) {
						const component = new SkillInvocationMessageComponent(
							skill,
							this.getMarkdownThemeWithSettings(),
							this.outputPad,
							this.getMarkdownTransformers(),
							options?.messageId,
							options?.timestamp,
						);
						component.setExpanded(this.toolOutputExpanded);
						this.chatContainer.addChild(component);
					}
					if (prompt || attachments.length > 0) {
						if (skill) this.chatContainer.addChild(new Spacer(1));
						const userComponent = new UserMessageComponent(
							prompt,
							this.getMarkdownThemeWithSettings(),
							this.outputPad,
							this.getMarkdownTransformers(),
							options?.messageId,
							options?.timestamp,
							{ ...this.getMessageImageOptions(), attachments },
						);
						this.chatContainer.addChild(userComponent);
					}
				}
				break;
			}
			case "assistant": {
				const assistantComponent = new AssistantMessageComponent(
					message,
					this.hideThinkingBlock,
					this.getMarkdownThemeWithSettings(),
					this.hiddenThinkingLabel,
					this.outputPad,
					this.getMarkdownTransformers(),
					options?.messageId,
					options?.timestamp,
					!!this.compactView,
					this.getMessageImageOptions(),
					this.session.extensionRunner.getMarkdownRenderDecorators(),
					this.isHiddenTool,
				);
				this.chatContainer.addChild(assistantComponent);
				break;
			}
			case "toolResult": {
				// Tool results are rendered inline with tool calls, handled separately
				break;
			}
			default: {
				const _exhaustive: never = message;
			}
		}
	}

	private renderSessionItems(
		items: readonly RenderSessionItem[],
		sourceEntries: ReadonlyMap<AgentMessage, SessionEntry> | undefined,
		options: { updateFooter?: boolean; suppressRequestRender?: boolean; transcriptExit?: boolean } = {},
	): void {
		const renderedPendingTools = new Map<string, { component: ToolExecutionComponent; customResult: boolean }>();
		const showMisses = this.settingsManager.getNotices().cacheMisses;

		if (options.updateFooter) {
			this.footer.invalidate();
			this.updateEditorBorderColor();
		}

		for (const item of items) {
			if (item instanceof TranscriptDiagnostic) {
				item.invalidate();
				this.chatContainer.addChild(item);
				this.deferredDiagnostics.delete(item.afterId);
				continue;
			}
			if (isCustomSessionEntry(item)) {
				this.addCustomEntryToChat(item);
				continue;
			}
			if (isUsageSessionEntry(item)) {
				this.addCacheWarmingUsage(item);
				continue;
			}
			if (isCompactionCostNotice(item)) {
				this.addCompactionCostNotice(item);
				continue;
			}

			const message = item;
			const entry = sourceEntries?.get(message);
			// Assistant messages need special handling for tool calls
			if (message.role === "assistant") {
				this.addMessageToChat(message, {
					messageId: entry?.id,
					timestamp: entry?.timestamp,
				});
				// Render tool call components
				for (const content of message.content) {
					if (content.type === "toolCall") {
						const definition = this.getRegisteredToolDefinition(content.name);
						if (isHiddenTranscriptTool(content.name, definition)) continue;
						// A live row keeps its partial output, timer and unsaved result; history only places it.
						const liveComponent = this.pendingTools.get(content.id);
						if (liveComponent) {
							this.chatContainer.addChild(liveComponent);
							continue;
						}
						const deferDisplay = canRenderCompletedToolDirectly(content.name, definition);
						if (hasCustomToolRenderer(content.name, definition, "renderCall")) {
							this.markRendererEntryExposed(entry);
						}
						const component = new ToolExecutionComponent(
							content.name,
							content.id,
							content.arguments,
							{
								showImages: this.settingsManager.getShowImages(),
								imageWidthCells: this.settingsManager.getImageWidthCells(),
								compactView: !!this.compactView,
								outputPad: this.outputPad,
								expanded: deferDisplay && this.toolOutputExpanded,
								deferDisplay,
							},
							definition,
							this.ui,
							this.sessionManager.getCwd(),
						);
						if (!deferDisplay) component.setExpanded(this.toolOutputExpanded);
						this.chatContainer.addChild(component);

						if (message.stopReason === "aborted" || message.stopReason === "error") {
							let errorMessage: string;
							if (message.stopReason === "aborted") {
								const retryAttempt = this.session.retryAttempt;
								errorMessage =
									retryAttempt > 0
										? `Aborted after ${retryAttempt} retry attempt${retryAttempt > 1 ? "s" : ""}`
										: "Operation aborted";
							} else {
								errorMessage = message.errorMessage || "Error";
							}
							component.updateResult({ content: [{ type: "text", text: errorMessage }], isError: true });
						} else {
							renderedPendingTools.set(content.id, {
								component,
								customResult: hasCustomToolRenderer(content.name, definition, "renderResult"),
							});
						}
					}
				}
				if (showMisses && message.stopReason !== "aborted" && message.stopReason !== "error") {
					// Reconstruct ancestry once per transcript, and only if a mounted reply needs it.
					this.transcriptIndex.cacheMisses ??= collectCacheMisses(
						this.sessionManager.getEntries({ images: "defer" }),
						this.session.modelRuntime,
					);
					const miss = this.transcriptIndex.cacheMisses.get(message);
					if (miss) this.addCacheMissNotice(miss);
				}
			} else if (message.role === "toolResult") {
				// Match tool results to pending tool components
				const pending = renderedPendingTools.get(message.toolCallId);
				if (pending) {
					const result =
						options.transcriptExit && entry
							? transcriptExitMessage(
									message,
									entry,
									pending.customResult || pending.component.willRenderInlineImages(),
								)
							: message;
					if (pending.customResult) this.markRendererEntryExposed(entry);
					pending.component.updateResult(result.role === "toolResult" ? result : message);
					renderedPendingTools.delete(message.toolCallId);
				}
			} else {
				// All other messages use standard rendering
				this.addMessageToChat(message, {
					messageId: entry?.id,
					timestamp: entry?.timestamp,
					entry,
					transcriptExit: options.transcriptExit,
				});
			}
		}

		// No result can arrive for a call without a live row or saved result, e.g. after quitting while it ran.
		// Show the error that the model gets for it (see transformMessages in pi-ai).
		for (const { component } of renderedPendingTools.values()) {
			component.updateResult({ content: [{ type: "text", text: "No result provided" }], isError: true });
		}
		if (!options.suppressRequestRender) {
			this.ui.requestRender();
		}
	}

	private appendSessionEntriesSlice(
		entries: readonly SessionEntry[],
		options: { updateFooter?: boolean; suppressRequestRender?: boolean; transcriptExit?: boolean } = {},
	): void {
		const { items, sourceEntries } = projectSessionEntriesToRenderItems(
			entries,
			this.transcriptIndex.omitted,
			this.deferredDiagnostics,
			options.transcriptExit,
		);
		this.renderSessionItems(items, sourceEntries, options);
	}

	private prependDeferredTranscriptFrom(chunkStart: number, preserveViewport = true): boolean {
		if (this.deferredSessionEntries.length === 0 || this.hydratingDeferredTranscript) return false;
		const safeStart = this.transcriptUnitStart(this.deferredSessionEntries, chunkStart);
		if (safeStart >= this.deferredSessionEntries.length) return false;

		this.hydratingDeferredTranscript = true;
		try {
			const chunk = this.deferredSessionEntries.splice(safeStart);
			let addedComponents = false;
			const mutateContent = () => {
				const existingTranscript = this.chatContainer.children.splice(this.transcriptPrefixIndex);
				this.appendSessionEntriesSlice(chunk, {
					suppressRequestRender: true,
					transcriptExit: !preserveViewport,
				});
				addedComponents = this.chatContainer.children.length > this.transcriptPrefixIndex;
				const first = existingTranscript[0];
				const last = this.chatContainer.children.at(-1);
				// A conditional card may have produced no component. Keep the mounted notice and its group.
				if (
					addedComponents &&
					first instanceof CacheWarmingNotice &&
					last instanceof CacheWarmingNotice &&
					first.merge(last)
				) {
					this.chatContainer.children.pop();
				} else if (
					this.transcriptPrefixIndex === 0 &&
					addedComponents &&
					(first instanceof UserMessageComponent || first instanceof SkillInvocationMessageComponent)
				) {
					this.chatContainer.addChild(new Spacer(1));
				}
				for (const component of existingTranscript) this.chatContainer.addChild(component);
			};

			if (!preserveViewport) {
				mutateContent();
				return addedComponents;
			}
			if (this.renderer instanceof TuiAltScreen && this.transcriptScrollView) {
				this.renderer.scheduleScrollbackTrim(this.trimTranscriptForCompaction);
				// Initial layout and live viewport backfill measure the row gain themselves.
				if (TuiLayouts.isDeferredScrollLayout()) {
					mutateContent();
					return addedComponents;
				}
				const rows = this.renderer.prependScrollViewContent(this.transcriptScrollView, mutateContent);
				this.ui.requestRender();
				return rows > 0;
			}
			mutateContent();
			this.ui.requestRender();
			return addedComponents;
		} finally {
			this.hydratingDeferredTranscript = false;
		}
	}

	private deferredAssistantPresentation(message: AssistantMessage) {
		return assistantPresentation(
			message,
			{
				kind: "deferred",
				hideThinking: this.hideThinkingBlock,
				label: this.hiddenThinkingLabel,
				compact: !!this.compactView,
			},
			this.isHiddenTool,
		);
	}

	/** Registered cards can produce a row. Only their actual render can tell us they didn't. */
	private canMountTranscriptEntry(entry: SessionEntry): boolean {
		if (this.transcriptIndex.omitted.has(entry.id)) return false;
		switch (entry.type) {
			case "custom":
				return !!this.session.extensionRunner.getEntryRenderer(entry.customType);
			case "usage":
				return entry.kind === "cache_warm" && this.settingsManager.getNotices().cacheWarming;
			case "compaction":
			case "custom_message":
				return true;
			case "branch_summary":
				return !!entry.summary;
			case "message": {
				const message = entry.message;
				if (message.role === "user") {
					if (!message.content) return false;
					return !!this.getUserMessageText(message).trim() || this.getUserMessageAttachments(message).length > 0;
				}
				return message.role !== "system" && message.role !== "toolResult";
			}
			default:
				return false;
		}
	}

	private transcriptUnitStart(entries: readonly SessionEntry[], index: number): number {
		// Only inspect the run at the cut. State-only entries cannot separate two notice rows.
		const entry = entries[index]!;
		if (entry.type === "usage" && entry.kind === "cache_warm" && !entry.cacheWarmMissed) {
			for (let i = index - 1; i >= 0; i--) {
				const previous = entries[i]!;
				if (!this.canMountTranscriptEntry(previous)) continue;
				if (previous.type !== "usage" || !sameWarmRun(previous, entry)) break;
				index = i;
			}
		}
		return Math.max(0, index - (this.transcriptIndex.unitOffsets.get(entries[index]!) ?? 0));
	}

	/** Prefer a turn boundary, but never spend a page on a tail that cannot produce a row. */
	private transcriptPageStart(entries: readonly SessionEntry[], pageSize: number): number {
		const target = entries.length - pageSize;
		let assistant: number | undefined;
		for (let i = target; i >= 0; i--) {
			if (assistant !== undefined && target - i > MAX_TURN_BOUNDARY_LOOKBACK_ENTRIES) return assistant;
			const entry = entries[i]!;
			if (!this.canMountTranscriptEntry(entry)) continue;
			if (entry.type !== "message" || entry.message.role !== "assistant") return i;
			if (assistant === undefined) {
				const display = this.deferredAssistantPresentation(entry.message);
				if (display.prompt || display.hasToolCalls) assistant = i;
			}
		}
		return assistant ?? 0;
	}

	private prependTranscriptPage(pageSize: number): boolean {
		if (this.chatContainer.hasDeferredRows) return this.prependMountedRows(pageSize);
		return this.prependDeferredTranscriptFrom(this.transcriptPageStart(this.deferredSessionEntries, pageSize));
	}

	/** Reflow retained components before materializing any older session entries. */
	private prependMountedRows(count: number): boolean {
		const prepend = () => this.chatContainer.showOlderRows(count);
		if (
			TuiLayouts.isDeferredScrollLayout() ||
			!(this.renderer instanceof TuiAltScreen) ||
			!this.transcriptScrollView
		) {
			prepend();
			return true;
		}
		const rows = this.renderer.prependScrollViewContent(this.transcriptScrollView, prepend);
		this.ui.requestRender();
		return rows > 0;
	}

	/** Skip empty pages without chasing a collapsed activity group through the whole archive. */
	private readonly backfillTranscript = (page: number): boolean => {
		if (this.chatContainer.hasDeferredRows) return this.prependMountedRows(page);
		let remaining = this.chatContainer.children.length === this.transcriptPrefixIndex ? 2 : 1;
		let changed = false;
		while (remaining && this.deferredSessionEntries.length && !this.hydratingDeferredTranscript) {
			const before = this.chatContainer.children.length;
			if (this.prependTranscriptPage(page)) changed = true;
			// A merged warm changes the total but does not consume another visible page.
			if (this.chatContainer.children.length > before) remaining--;
		}
		return changed;
	};

	private prependPreviousPrompt(): boolean {
		if (this.chatContainer.hasDeferredRows) return this.prependMountedRows(this.renderer.terminal.rows);
		// Mount only through the nearest candidate. The renderer confirms its marker after Markdown transforms.
		const prompt = this.deferredSessionEntries.findLastIndex((entry) => {
			if (entry.type !== "message" || this.transcriptIndex.omitted.has(entry.id)) return false;
			const message = entry.message;
			if (message.role === "user") return !!message.content && !!this.userMessageParts(message).prompt.trim();
			return message.role === "assistant" && this.deferredAssistantPresentation(message).prompt;
		});
		return this.prependDeferredTranscriptFrom(Math.max(0, prompt));
	}

	private ensureFullTranscriptMounted(preserveViewport = true): void {
		if (this.chatContainer.hasDeferredRows) {
			if (preserveViewport) this.prependMountedRows(Infinity);
			else this.chatContainer.showOlderRows(Infinity);
		}
		if (this.deferredSessionEntries.length === 0) return;
		this.prependDeferredTranscriptFrom(0, preserveViewport);
	}

	private handleTranscriptBeforeScrollUp(targetScrollTop: number, scrollView: ScrollView): void {
		if (this.hydratingDeferredTranscript) return;
		let projectedScrollTop = targetScrollTop;
		while (
			projectedScrollTop < HYDRATE_SCROLL_THRESHOLD_ROWS &&
			(this.chatContainer.hasDeferredRows || this.deferredSessionEntries.length > 0)
		) {
			const beforeTop = scrollView.scrollTop;
			this.prependTranscriptPage(
				this.chatContainer.hasDeferredRows
					? Math.max(1, scrollView.viewportHeight)
					: HYDRATE_FULLSCREEN_TRANSCRIPT_ENTRIES,
			);
			projectedScrollTop += Math.max(0, scrollView.scrollTop - beforeTop);
		}
	}

	/**
	 * Render chronological branch entries to chat. Used for initial load and transcript rebuilds.
	 * @param entries Session entries on the active branch to render
	 * @param options.updateFooter Update footer state
	 */
	private renderSessionEntries(
		entries: SessionEntry[],
		options: { updateFooter?: boolean; minInitialEntries?: number } = {},
	): void {
		// Selection coordinates point into the transcript being replaced (#9311).
		if (this.renderer instanceof TuiAltScreen) this.renderer.resetTextSelection();
		this.deferredSessionEntries = [];
		this.deferredDiagnostics = new Map();
		this.transcriptPrefixIndex = this.chatContainer?.children.length ?? 0;

		const page = this.renderer instanceof TuiAltScreen ? Math.max(1, Math.floor(this.renderer.terminal.rows)) : 0;
		const minInitialEntries = Math.max(page, options.minInitialEntries ?? 0);
		const paged = this.renderer instanceof TuiAltScreen && entries.length > minInitialEntries;
		this.transcriptIndex = indexTranscript(entries, paged);
		const startIndex = paged
			? this.transcriptUnitStart(entries, this.transcriptPageStart(entries, minInitialEntries))
			: 0;

		if (startIndex > 0) {
			this.deferredSessionEntries = entries.slice(0, startIndex);
			this.appendSessionEntriesSlice(entries.slice(startIndex), {
				updateFooter: options.updateFooter,
			});
			this.chatContainer.fillFirstPage = (rows) => rows < page && this.backfillTranscript(page);
			return;
		}

		const { items, sourceEntries } = projectSessionEntriesToRenderItems(entries, this.transcriptIndex.omitted);
		this.renderSessionItems(items, sourceEntries, options);
	}

	/** The last two summaries bound mounted rows, never the history available to the reader. */
	private readonly trimTranscriptForCompaction = (viewportHeight: number): "trimmed" | "defer" | "unchanged" => {
		const children = this.chatContainer.children;
		let summaries = 0;
		for (let i = children.length - 1; i >= this.transcriptPrefixIndex; i--) {
			const child = children[i];
			if (!(child instanceof CompactionSummaryMessageComponent) || ++summaries !== 2) continue;
			// Keep diagnostics printed immediately before the summary with its conditional spacer.
			let end = i - 1;
			while (end > this.transcriptPrefixIndex && children[end - 1] instanceof TranscriptDiagnostic) end--;
			const count = end - this.transcriptPrefixIndex;
			if (count <= 0 || !child.messageId) return "unchanged";
			if (!this.chatContainer.hasRowsAfter(child, viewportHeight)) return "defer";

			// Include entries appended since resume. Only fetch metadata; decoding archived
			// images and constructing their components waits for the next upward scroll.
			const branch = this.sessionManager.getBranch({ images: "defer" });
			const cut = branch.findLastIndex((entry) => entry.id === child.messageId);
			if (cut <= 0) return "unchanged";
			const index = indexTranscript(branch, true);
			if (index.unitOffsets.has(branch[cut]!)) return "unchanged";
			branch.length = cut;
			this.transcriptIndex = index;
			this.deferredSessionEntries = branch;
			for (let j = this.transcriptPrefixIndex; j < end; j++) {
				const row = children[j];
				if (!(row instanceof TranscriptDiagnostic)) continue;
				const rows = this.deferredDiagnostics.get(row.afterId);
				if (rows) rows.push(row);
				else this.deferredDiagnostics.set(row.afterId, [row]);
			}
			this.chatContainer.removeTranscriptRange(this.transcriptPrefixIndex, count);
			return "trimmed";
		}
		return "unchanged";
	};

	/** Keep live rows intact, including any idle `!` command running past the new boundary. */
	private appendCompactionToChat(
		compaction: Pick<CompactionEntry, "id" | "timestamp" | "summary" | "tokensBefore" | "usage">,
	): void {
		if (this.renderer instanceof TuiAltScreen) this.renderer.scheduleScrollbackTrim(this.trimTranscriptForCompaction);
		this.addMessageToChat(
			createCompactionSummaryMessage(compaction.summary, compaction.tokensBefore, compaction.timestamp),
			{ messageId: compaction.id, timestamp: compaction.timestamp },
		);
		if (compaction.usage) {
			this.addCompactionCostNotice({
				type: "compaction_cost",
				kind: "compaction",
				usage: compaction.usage,
			});
		}
		if (this.bashComponent && !this.pendingBashComponents.includes(this.bashComponent)) {
			this.chatContainer.removeChild(this.bashComponent);
			this.chatContainer.addChild(this.bashComponent);
		}
		this.footer.invalidate();
	}

	private addCacheWarmingUsage(entry: UsageEntry): void {
		if (!this.settingsManager.getNotices().cacheWarming) return;
		const previous = this.chatContainer.children.at(-1);
		if (previous instanceof CacheWarmingNotice && previous.merge(entry)) return;
		addChatActivity(this.chatContainer, new CacheWarmingNotice(entry));
	}

	/**
	 * Render billing usage for a compaction or branch summary. The notice is derived
	 * from persisted summary usage and is not stored as a separate session entry.
	 */
	private addCompactionCostNotice(notice: CompactionCostNotice): void {
		if (!this.settingsManager.getNotices().compactionCosts) return;

		const { usage } = notice;
		const tokens = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
		const cost = usage.cost.total >= 0.01 ? ` (~$${usage.cost.total.toFixed(2)})` : "";
		const label = notice.kind === "compaction" ? "Compaction" : "Branch summary";
		this.chatContainer.addChild(new Spacer(1));
		addChatActivity(
			this.chatContainer,
			new ThemedText(() => theme.fg("warning", `${label}: ${formatTokens(tokens)} tokens billed${cost}`), 1, 0),
		);
	}

	/** List the provider and reasons reported for dropped thinking blocks / reasoning items on `message`. */
	private static droppedThinkingReport(message: AssistantMessage): {
		providerLabel: "Anthropic" | "OpenAI";
		noun: { singular: string; plural: string };
		reasons: unknown[];
	} {
		const anthropicReasons: unknown[] = [];
		const openaiReasons: unknown[] = [];
		for (const diagnostic of message.diagnostics ?? []) {
			const transformations = diagnostic.details?.transformations;
			if (!Array.isArray(transformations)) continue;
			if (diagnostic.type === "anthropic_input_transformations") {
				for (const transformation of transformations as unknown[]) {
					if (typeof transformation !== "object" || transformation === null) continue;
					const { type, reason } = transformation as Record<string, unknown>;
					if (type === "thinking_dropped") anthropicReasons.push(reason);
				}
			} else if (diagnostic.type === "openai_input_transformations") {
				for (const transformation of transformations as unknown[]) {
					if (typeof transformation !== "object" || transformation === null) continue;
					const { type, action, reason } = transformation as Record<string, unknown>;
					if (type === "reasoning" && action === "removed") openaiReasons.push(reason);
				}
			}
		}
		if (openaiReasons.length > 0 && anthropicReasons.length === 0) {
			return {
				providerLabel: "OpenAI",
				noun: { singular: "reasoning item", plural: "reasoning items" },
				reasons: openaiReasons,
			};
		}
		return {
			providerLabel: "Anthropic",
			noun: { singular: "thinking block", plural: "thinking blocks" },
			reasons: anthropicReasons,
		};
	}

	/**
	 * Count the dropped thinking blocks that a response in the current context window need not
	 * announce. The window starts at the branch's latest compaction. A block counts whatever reason
	 * its report gives: Anthropic drops a block once and reports one reason for it.
	 *
	 * - Reported: the highest count of an earlier response in the window. The last response is not
	 *   enough: a report lists every block dropped from its request, and with message threads only
	 *   a full request gets one, so a restarted thread repeats the report of several responses ago.
	 * - Expected, until the window has a report: the thinking blocks the compaction kept. Anthropic
	 *   drops them because the summary replaced the history they were written for. Kept blocks that
	 *   are not sent as thinking lower the real count, so a report replaces this one. A compaction
	 *   with a provider summary block expects none: the block stands for that history, so Anthropic
	 *   keeps the kept blocks.
	 */
	private static countKnownThinkingDrops(branch: SessionEntry[], providerLabel: "Anthropic" | "OpenAI"): number {
		let reported = 0;
		for (let i = branch.length - 1; i >= 0; i--) {
			const entry = branch[i];
			if (entry.type === "message" && entry.message.role === "assistant") {
				const report = InteractiveMode.droppedThinkingReport(entry.message);
				if (report.providerLabel === providerLabel) {
					reported = Math.max(reported, report.reasons.length);
				}
			}
			if (entry.type !== "compaction") continue;
			if (reported > 0) return reported;
			if (entry.providerSummary?.block) return 0;

			// A compaction that kept nothing names itself as the first kept entry.
			const firstKept = branch.findIndex((kept) => kept.id === entry.firstKeptEntryId);
			let keptThinkingBlocks = 0;
			for (const kept of firstKept < 0 ? [] : branch.slice(firstKept, i)) {
				if (kept.type === "message" && kept.message.role === "assistant") {
					keptThinkingBlocks += kept.message.content.filter((block) => block.type === "thinking").length;
				}
			}
			return keptThinkingBlocks;
		}
		return reported;
	}

	private maybeShowThinkingDropNotice(message: AssistantMessage): void {
		if (!this.settingsManager.getNotices().reasoningDrops) return;

		const { providerLabel, noun: nouns, reasons } = InteractiveMode.droppedThinkingReport(message);
		const droppedCount = reasons.length;
		if (droppedCount === 0) return;

		// message_end reaches the UI before the current message is persisted,
		// so the branch holds only the responses before it.
		if (
			droppedCount <=
			InteractiveMode.countKnownThinkingDrops(this.sessionManager.getBranch({ images: "defer" }), providerLabel)
		) {
			return;
		}

		// Name a cause only when every dropped block/item reports it. Other reasons (such as another
		// organization) and mixed or missing reasons get no cause.
		const cause = reasons.every((reason) => reason === "prefix_binding_mismatch" || reason === "prefix_mismatch")
			? " after the earlier prompt changed"
			: reasons.every((reason) => reason === "model_binding_mismatch" || reason === "model_mismatch")
				? " written by another model"
				: reasons.every((reason) => reason === "end_user_mismatch")
					? " for another end user"
					: "";
		const noun = droppedCount === 1 ? nouns.singular : nouns.plural;
		this.chatContainer.addChild(new Spacer(1));
		addChatActivity(
			this.chatContainer,
			new ThemedText(
				() => theme.fg("warning", `${providerLabel} dropped ${droppedCount} ${noun}${cause} (details in session)`),
				1,
				0,
			),
		);
	}

	/** Show significant token-count overlap estimates, not a cache-cause diagnosis. */
	private maybeShowCacheMissNotice(message: AssistantMessage): void {
		if (!this.settingsManager.getNotices().cacheMisses) return;

		// Entries don't contain `message` yet: message_end fires before persistence.
		const miss = detectCacheMiss(
			this.sessionManager.getBranch({ images: "defer" }),
			message,
			this.session.modelRuntime,
		);
		if (miss) this.addCacheMissNotice(miss);
	}

	private addCacheMissNotice(miss: CacheMiss): void {
		if (miss.missedTokens < 20_000 && miss.missedCost < 0.1) return;

		const readPriceNote =
			miss.readPriceSource === "catalog"
				? ", catalog read price"
				: miss.readPriceSource === "ancestor"
					? ", prior observed read price"
					: "";
		const cost =
			miss.readPriceSource === "unknown"
				? " (extra cost unknown)"
				: miss.missedCost >= 0.01
					? ` (~$${miss.missedCost.toFixed(2)} extra${readPriceNote})`
					: "";
		const transitions = [
			...(miss.modelChanged ? ["model/provider"] : []),
			...(miss.thinkingChanged ? ["thinking level"] : []),
			...(miss.credentialChanged ? ["account"] : []),
		];
		const label =
			transitions.length > 0 ? `Expected cache transition (${transitions.join(", ")})` : "Cache miss estimate";
		const detail = `${formatTokens(miss.missedTokens)} estimated uncached overlap tokens${cost}`;
		this.chatContainer.addChild(new Spacer(1));
		addChatActivity(this.chatContainer, new ThemedText(() => theme.fg("warning", `${label}: ${detail}`), 1, 0));
	}

	renderInitialMessages(reportStartupProgress = false): void {
		const entries = activeSessionBranch(this.sessionManager).path.slice();
		const reportProgress = reportStartupProgress ? this.options.restartStartupProgress : undefined;
		let progressCount = 0;
		// Editor history spans the active branch, even for prompts not mounted yet.
		for (let i = 0; i < entries.length; i++) {
			const entry = entries[i]!;
			if (reportProgress && (i + 1) % 1024 === 0) {
				progressCount = i + 1;
				reportProgress("rendering the transcript", progressCount);
			}
			if (entry.type !== "message" || entry.message.role !== "user" || !entry.message.content) continue;
			const text = this.getUserMessageText(entry.message);
			if (text) this.editor.addToHistory?.(text);
		}
		if (reportProgress && entries.length > progressCount) {
			progressCount = entries.length;
			reportProgress("rendering the transcript", progressCount);
		}
		this.renderSessionEntries(entries, { updateFooter: true });
		if (reportProgress) {
			reportProgress("rendering the transcript", progressCount + 1);
		}
		this.renderProjectTrustWarningIfNeeded();

		// Show compaction info if session was compacted
		const allEntries = readonlySessionEntries(this.sessionManager);
		const compactionCount = allEntries.filter((e) => e.type === "compaction").length;
		if (compactionCount > 0) {
			const times = compactionCount === 1 ? "1 time" : `${compactionCount} times`;
			this.showStatus(`Session compacted ${times}`);
		}
	}

	private renderProjectTrustWarningIfNeeded(): void {
		if (this.settingsManager.isProjectTrusted() || !hasTrustRequiringProjectResources(this.sessionManager.getCwd())) {
			return;
		}

		if (this.chatContainer.children.length > 0) {
			this.chatContainer.addChild(new Spacer(1));
		}
		this.chatContainer.addChild(
			new ThemedText(
				() =>
					theme.fg(
						"warning",
						`This project is not trusted. Project ${CONFIG_DIR_NAME} resources and packages are ignored. Use /trust to save a trust decision, then restart pi.`,
					),
				1,
				0,
			),
		);
	}

	async getUserInput(): Promise<string>;
	async getUserInput(format: "prompt"): Promise<UserInput>;
	async getUserInput(format?: "prompt"): Promise<UserInput> {
		while (this.session.workingSessionGate.reserved) await this.session.workingSessionGate.waitForRelease();
		const next = this.restoredInputPaused ? undefined : this.pendingUserInputs.shift();
		const input =
			next ??
			(await new Promise<UserInput>((resolve) => {
				this.onInputCallback = (value) => {
					this.onInputCallback = undefined;
					resolve(value);
				};
			}));
		return format === "prompt" || typeof input === "string" ? input : input.text;
	}

	private rebuildChatFromMessages(): void {
		const entries = this.sessionManager.getBranch({ images: "defer" });
		const alreadyMountedEntries = entries.length - this.deferredSessionEntries.length;
		disposeChatContainer(this.chatContainer, this.pendingTools ? new Set(this.pendingTools.values()) : undefined);
		this.lastFailedTurnComponents = [];
		this.activeRetryErrorComponents = [];
		this.renderSessionEntries(entries, {
			minInitialEntries: this.transcriptScrollView?.isFollowingEnd === false ? alreadyMountedEntries : undefined,
		});
		this.showUnsavedRows();
	}

	/**
	 * After a transcript rebuild within the session, show again what it has not saved yet: the response still
	 * streaming, the rows of its tool calls and a running `!` command. The rebuild already placed rows of saved calls.
	 */
	private showUnsavedRows(): void {
		const rows: (Component | undefined)[] = [this.streamingComponent, ...this.pendingTools.values()];
		// A command started while the agent works waits in the pending area, which rebuilds keep.
		if (this.bashComponent && !this.pendingBashComponents.includes(this.bashComponent)) rows.push(this.bashComponent);
		for (const row of rows) {
			if (row && !this.chatContainer.children.includes(row)) this.chatContainer.addChild(row);
		}
	}

	// =========================================================================
	// Key handlers
	// =========================================================================

	private handleCtrlC(): void {
		const now = Date.now();
		if (now - this.lastSigintTime < 500) {
			void this.shutdown();
		} else {
			this.clearEditor();
			this.lastSigintTime = now;
		}
	}

	private handleCtrlD(): void {
		// Only called when editor is empty (enforced by CustomEditor)
		void this.shutdown();
	}

	/**
	 * Gracefully shutdown the agent.
	 * Stops the TUI before emitting shutdown events so extension UI cleanup cannot
	 * repaint the final frame while the process is exiting.
	 */
	private isShuttingDown = false;
	private terminalLost = false;

	private async shutdown(options?: { fromSignal?: boolean; fromExtension?: boolean }): Promise<void> {
		InteractiveMode.cancelEmptySessionResumeHint(this);
		// A real quit or signal can still cancel a handoff without starting teardown again.
		const restarting = this.options?.managedRestart?.beginShutdown(
			options?.fromSignal ? "signal" : options?.fromExtension ? "extension" : "user",
		);
		if (this.isShuttingDown) return;
		this.isShuttingDown = true;
		beginProcessExit();
		// Keep signal handlers registered until terminal cleanup has completed.
		// `signal-exit` checks the listener list during the same SIGTERM/SIGHUP
		// dispatch and re-sends the signal if only its own listeners remain.

		if (!options?.fromSignal) {
			// On interactive quit stop the TUI before session_shutdown so extension cleanup
			// cannot repaint the final frame. Close admission before draining input.
			this.session.workingSessionGate.closeTurnAdmission();
			this.session.extensionRunner.cancelPendingUI();
			this.themeController.disableAutoSync();
			// Drain Kitty key releases on quit, but preserve new input and the resume command on restart.
			if (!restarting) {
				await this.ui.terminal.drainInput(1000);
				if (!this.terminalLost) this.programResume?.clear();
			}
			// A fullscreen replacement reopens the transcript, so keep it out of shell scrollback.
			if (!this.terminalLost) await this.stop(restarting ? "resume-hint" : undefined);
		}

		let failure: string | undefined;
		try {
			await this.runtimeHost.dispose({
				disposition: () => this.options?.managedRestart?.disposition(),
				processExiting: true,
			});
			if (!options?.fromSignal) await this.options?.managedRestart?.completeShutdown();
		} catch (error) {
			// Report only the summary, never nested unlink errors containing private file paths.
			failure = `${restarting ? "Restart" : "Shutdown"} failed: ${error instanceof Error ? error.message : String(error)}`;
		}

		// On a signal, settle session_shutdown before touching a potentially dead terminal (#5080).
		// Even failed resource cleanup must not skip restoring a live terminal.
		if (options?.fromSignal && !this.terminalLost) {
			this.themeController.disableAutoSync();
			await this.ui.terminal.drainInput(1000);
			if (!this.terminalLost) await this.stop();
		}

		if (!this.terminalLost) {
			if (failure) process.stderr.write(`${chalk.red(failure)}\n`);
			const resumeCommand = options?.fromSignal ? undefined : formatResumeCommand(this.sessionManager);
			if (resumeCommand && (!restarting || failure)) {
				// Own line so the command can be selected with a triple-click (#12237).
				process.stdout.write(`${chalk.dim("To resume this session:")}\n${resumeCommand}\n`);
			}
			await flushStdout();
		}

		// dispose() only starts killing a running `!` command, which on Windows loses the race with
		// exit. After the last await, so it also catches a shell spawned after the abort.
		killTrackedDetachedChildren();
		process.exit(this.terminalLost ? 129 : failure ? 1 : 0);
	}

	/**
	 * Shut down after the terminal went away (see DEAD_TERMINAL_ERROR_CODES). No output can be shown
	 * and no input can arrive anymore, so running on would leave a headless process nobody can reach.
	 * Unix usually sends SIGHUP as well, which starts the signal shutdown; Windows sends no signal when
	 * the console host exits, so this is its only shutdown path (#12317).
	 *
	 * Like the signal shutdown, it settles the session and emits session_shutdown so the aborted turn is
	 * saved and extensions can stop their work, but it writes nothing to the terminal. The error is
	 * recorded instead, so the next start can say why pi disappeared; stderr is the same dead terminal.
	 * A shutdown that is already running (SIGHUP) finishes on its own and records nothing. Either way
	 * the process exits with 129 (128 + SIGHUP) after at most TERMINAL_LOST_EXIT_TIMEOUT_MS.
	 */
	private handleTerminalLost(error: Error): void {
		if (this.terminalLost) return;
		this.terminalLost = true;
		beginProcessExit();
		const exit = () => {
			// dispose() only starts killing a running `!` command (see shutdown()).
			killTrackedDetachedChildren();
			process.exit(129);
		};
		setTimeout(exit, TERMINAL_LOST_EXIT_TIMEOUT_MS);
		this.options?.managedRestart?.beginShutdown("signal");
		if (this.isShuttingDown) return;
		this.isShuttingDown = true;
		this.recordCrash("terminal_lost", error);
		killTrackedDetachedChildren();
		void this.runtimeHost
			.dispose({ disposition: () => this.options?.managedRestart?.disposition(), processExiting: true })
			.then(exit, exit);
	}

	/**
	 * Last-resort handler for uncaught exceptions. The TUI puts stdin into raw
	 * mode and hides the cursor; without this handler, an uncaught throw from
	 * anywhere (e.g. an extension's async `ChildProcess.on("exit")` callback)
	 * tears down the process while leaving the terminal in raw mode with no
	 * cursor, requiring `stty sane && reset` to recover.
	 *
	 * Unlike handleTerminalLost, the terminal is still alive here, so we
	 * call ui.stop() to restore cooked mode, the cursor, and disable bracketed
	 * paste / Kitty / modifyOtherKeys sequences.
	 *
	 * Terminal errors never get here: they are emitted on the std streams,
	 * whose error handler takes them. An uncaught EPIPE or EIO comes from
	 * something else, such as a write to the stdin of an exited child process,
	 * and is a real crash (#12317).
	 */
	private uncaughtCrash(error: Error): never {
		if (this.isShuttingDown) {
			process.exit(1);
		}
		this.isShuttingDown = true;
		try {
			this.unregisterSignalHandlers();
		} catch {}
		try {
			killTrackedDetachedChildren();
		} catch {}
		try {
			this.ui.stop();
		} catch {}
		console.error(`${APP_NAME} exiting due to uncaughtException:`);
		console.error(error);
		const extensionHint = this.getCrashExtensionHint(error);
		if (extensionHint) console.error(`\n${extensionHint}`);
		if (this.recordCrash("uncaught_exception", error)) {
			console.error(`\n${this.crashReportInstructions()}`);
		}
		process.exit(1);
	}

	/**
	 * Check if shutdown was requested and perform shutdown if so.
	 */
	private async checkShutdownRequested(): Promise<void> {
		if (!this.shutdownRequested) return;
		await this.shutdown({ fromExtension: true });
	}

	private registerSignalHandlers(): void {
		this.unregisterSignalHandlers();

		const signals: NodeJS.Signals[] = ["SIGTERM", "SIGHUP"];
		// Without a listener, a console Ctrl+Break ends the process without running any JavaScript,
		// leaving the alternate screen, mouse reporting and keyboard modes on (#12133). Raw mode does
		// not block it, and a console child calling GenerateConsoleCtrlEvent(CTRL_BREAK_EVENT) on a
		// process that is not a group leader sends it to every process in the console.
		if (process.platform === "win32") signals.push("SIGBREAK");

		for (const signal of signals) {
			const handler = () => {
				// SIGHUP no longer hard-exits: graceful shutdown emits session_shutdown
				// first, then attempts terminal restore. A genuinely dead terminal
				// surfaces as EIO, which the stream error handler turns into a bounded
				// wait for this shutdown (see #4144, #5080).
				killTrackedDetachedChildren();
				void this.shutdown({ fromSignal: true });
			};
			process.prependListener(signal, handler);
			this.signalCleanupHandlers.push(() => process.off(signal, handler));
		}

		const terminalErrorHandler = (error: Error) => {
			if (!isDeadTerminalError(error)) throw error;
			this.handleTerminalLost(error);
		};
		// stdin needs the handler too: once the terminal is gone, reads and setRawMode
		// fail with EIO (orphaned background process group) or ENOTTY (revoked tty).
		// Node emits these as stream errors, which are uncaught without a listener.
		for (const stream of [process.stdin, process.stdout, process.stderr]) {
			stream.on("error", terminalErrorHandler);
			this.signalCleanupHandlers.push(() => stream.off("error", terminalErrorHandler));
		}

		// Restore the terminal before the process dies on any uncaught throw.
		// Without this, an unhandled exception from extension code (or anywhere
		// in pi) leaves the terminal in raw mode with no cursor.
		const uncaughtExceptionHandler = (error: Error) => this.uncaughtCrash(error);
		process.prependListener("uncaughtException", uncaughtExceptionHandler);
		this.signalCleanupHandlers.push(() => process.off("uncaughtException", uncaughtExceptionHandler));
	}

	private unregisterSignalHandlers(): void {
		for (const cleanup of this.signalCleanupHandlers) {
			cleanup();
		}
		this.signalCleanupHandlers = [];
	}

	private handleCtrlZ(): void {
		if (process.platform === "win32") {
			this.showStatus("Suspend to background is not supported on Windows");
			return;
		}

		// Keep the event loop alive while suspended. Without this, stopping the TUI
		// can leave Node with no ref'ed handles, causing the process to exit on fg
		// before the SIGCONT handler gets a chance to restore the terminal.
		const suspendKeepAlive = setInterval(() => {}, 2 ** 30);

		// Ignore SIGINT while suspended so Ctrl+C in the terminal does not
		// kill the backgrounded process. The handler is removed on resume.
		const ignoreSigint = () => {};
		process.on("SIGINT", ignoreSigint);

		let stopped = false;
		const resume = () => {
			clearInterval(suspendKeepAlive);
			process.removeListener("SIGINT", ignoreSigint);
			if (!stopped) return;
			this.ui.start();
			this.programResume?.reportAgain();
			this.ui.requestRender(true);
		};
		process.once("SIGCONT", resume);

		try {
			// Stop the TUI (restore terminal to normal mode)
			this.ui.stop();
			stopped = true;

			// Send SIGTSTP to process group (pid=0 means all processes in group)
			process.kill(0, "SIGTSTP");
		} catch (error) {
			process.removeListener("SIGCONT", resume);
			resume();
			this.showError(`Could not suspend: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	private async handleFollowUp(): Promise<void> {
		const draft = (this.editor.getExpandedText?.() ?? this.editor.getText()).trim();
		const idle = !this.session.isCompacting && !this.session.isStreaming;
		if (!draft || (idle && !this.editor.onSubmit)) return;
		const markers = this.editor.atomicMarkers;
		if (this.editor.resetForSubmit) this.editor.resetForSubmit();
		else this.editor.setText("");

		// When idle, let the normal submit path consume the draft, including its attachments.
		if (idle) {
			await this.editor.onSubmit?.(draft, markers);
			return;
		}
		await this.submitActiveEditorDraft({
			...this.takeDraft(draft, markers),
			mode: "followUp",
			origin: { kind: "human" },
		});
	}

	private handleDequeue(): void {
		const restored = this.restoreQueuedMessagesToEditor();
		if (restored === 0) {
			this.showStatus("No queued prompts to restore");
		} else {
			this.showStatus(`Restored ${restored} queued prompt${restored > 1 ? "s" : ""} to editor`);
		}
	}

	private updateEditorBorderColor(): void {
		if (this.isBashMode) {
			this.editor.borderColor = theme.getBashModeBorderColor();
		} else {
			const level = this.session.thinkingLevel || "off";
			this.editor.borderColor = theme.getThinkingBorderColor(level);
		}
		this.activeStatusIndicator?.invalidate();
		this.ui.requestRender();
	}

	private cycleThinkingLevel(): void {
		const newLevel = this.session.cycleThinkingLevel();
		if (newLevel === undefined) {
			this.showStatus("Current model does not support thinking");
		} else {
			this.footer.invalidate();
			this.updateEditorBorderColor();
			this.showThinkingStatus(newLevel, false);
		}
	}

	private async cycleModel(direction: "forward" | "backward"): Promise<void> {
		try {
			const result = await this.session.cycleModel(direction);
			if (result === undefined) {
				const msg = this.session.scopedModels.length > 0 ? "Only one model in scope" : "Only one model available";
				this.showStatus(msg);
			} else {
				this.footer.invalidate();
				this.updateEditorBorderColor();
				const thinkingStr = this.session.persistent
					? " (persistent)"
					: result.model.reasoning && result.thinkingLevel !== "off"
						? ` (thinking: ${result.thinkingLevel})`
						: "";
				this.showStatus(`Switched to ${result.model.name || result.model.id}${thinkingStr}`);
				void this.maybeWarnAboutAnthropicSubscriptionAuth(result.model);
			}
		} catch (error) {
			this.showError(error instanceof Error ? error.message : String(error));
		}
	}

	private toggleToolOutputExpansion(): void {
		this.setToolsExpanded(!this.toolOutputExpanded);
	}

	private setToolsExpanded(expanded: boolean, force = false): void {
		if (!force && expanded === this.toolOutputExpanded) return;

		this.toolOutputExpanded = expanded;
		if (isExpandable(this.chatContainer)) this.chatContainer.setExpanded(expanded);
		const activeHeader = this.customHeader ?? this.builtInHeader;
		if (isExpandable(activeHeader)) {
			activeHeader.setExpanded(expanded);
		}
		for (const container of [this.loadedResourcesContainer, this.chatContainer, this.pendingMessagesContainer]) {
			for (const child of container?.children ?? []) {
				if (isExpandable(child)) {
					child.setExpanded(expanded);
				}
			}
		}
		this.showStatus(`Tool output: ${expanded ? "expanded" : "collapsed"}`);
	}

	private setCompactView(compactView: CompactView): void {
		this.settingsManager.setCompactView(compactView);
		if (compactView === this.compactView) return;
		const entering = compactView && !this.compactView;
		this.compactView = compactView;
		this.chatContainer.setCompactView(compactView);
		if (entering) this.setToolsExpanded(false, true);
		for (const container of [this.chatContainer, this.pendingMessagesContainer]) {
			for (const child of container.children) {
				if (
					child instanceof ToolExecutionComponent ||
					child instanceof BashExecutionComponent ||
					child instanceof AssistantMessageComponent ||
					child instanceof CustomMessageComponent ||
					child instanceof CustomEntryComponent ||
					child instanceof CompactionSummaryMessageComponent ||
					child instanceof BranchSummaryMessageComponent
				)
					child.setCompactView(!!compactView);
			}
		}
		this.showStatus(`Compact view: ${compactView === "hybrid" ? "hybrid" : compactView ? "on" : "off"}`);
	}

	/** Update rendered assistant messages without rebuilding live tool components. */
	private updateThinkingBlockVisibility(): void {
		for (const child of this.chatContainer.children) {
			if (child instanceof AssistantMessageComponent) {
				child.setHideThinkingBlock(this.hideThinkingBlock);
			}
		}
		this.ui.requestRender();
	}

	private toggleThinkingBlockVisibility(): void {
		this.hideThinkingBlock = !this.hideThinkingBlock;
		this.settingsManager.setHideThinkingBlock(this.hideThinkingBlock);
		this.updateThinkingBlockVisibility();
		this.showStatus(`Thinking blocks: ${this.hideThinkingBlock ? "hidden" : "visible"}`);
	}

	private async handleOpenExternalEditor(): Promise<void> {
		return this.session.workingSessionGate.run(() => this._handleOpenExternalEditor());
	}

	private async _handleOpenExternalEditor(): Promise<void> {
		const editorCmd = this.settingsManager.getExternalEditorCommand();
		const content = this.editor.getExpandedText?.() ?? this.editor.getText();
		await withExternalEditor(this.ui, editorCmd, async () => {
			const result = await editInExternalEditor({
				command: editorCmd,
				content,
			});
			if (result.status === "complete") {
				this.editor.setText(result.content);
			} else {
				this.showStatus(result.message);
			}
		});
	}

	// =========================================================================
	// UI helpers
	// =========================================================================

	clearEditor(): void {
		this.editor.setText("");
		this.ui.requestRender();
	}

	showError(errorMessage: string): void {
		this.chatContainer.addChild(
			new TranscriptDiagnostic(
				this.session,
				this.pendingMessageDiagnostics,
				new Spacer(1),
				new ThemedText(() => theme.fg("error", `Error: ${errorMessage}`), this.outputPad, 0),
			),
		);
		this.ui.requestRender();
	}

	showWarning(warningMessage: string): void {
		this.chatContainer.addChild(
			new TranscriptDiagnostic(
				this.session,
				this.pendingMessageDiagnostics,
				new Spacer(1),
				new ThemedText(() => theme.fg("warning", `Warning: ${warningMessage}`), 1, 0),
			),
		);
		this.ui.requestRender();
	}

	showNewVersionNotification(release: LatestPiRelease): void {
		const updateInstruction = () =>
			theme.fg("muted", `New version ${release.version} is available. Run `) +
			theme.fg("accent", `${APP_NAME} update`);
		const changelogUrl = "https://pi.dev/changelog";
		const changelogLine = () => {
			const changelogLink = getCapabilities().hyperlinks
				? hyperlink(theme.fg("accent", changelogUrl), changelogUrl)
				: theme.fg("accent", changelogUrl);
			return theme.fg("muted", "Changelog: ") + changelogLink;
		};
		const note = release.note?.trim();

		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new DynamicBorder((text) => theme.fg("warning", text)));
		this.chatContainer.addChild(
			new ThemedText(() => `${theme.bold(theme.fg("warning", "Update Available"))}\n${updateInstruction()}`, 1, 0),
		);
		if (note) {
			this.chatContainer.addChild(new Spacer(1));
			this.chatContainer.addChild(
				this.createChangelogMarkdown(note, 1, 0, { color: (text) => theme.fg("muted", text) }),
			);
			this.chatContainer.addChild(new Spacer(1));
		}
		this.chatContainer.addChild(new ThemedText(changelogLine, 1, 0));
		this.chatContainer.addChild(new DynamicBorder((text) => theme.fg("warning", text)));
		this.ui.requestRender();
	}

	showPackageUpdateNotification(packages: string[]): void {
		const updateInstruction = () =>
			theme.fg("muted", "Package updates are available. Run ") +
			theme.fg("accent", `${APP_NAME} update --extensions`);
		const packageLines = packages.map((pkg) => `- ${pkg}`).join("\n");

		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new DynamicBorder((text) => theme.fg("warning", text)));
		this.chatContainer.addChild(
			new ThemedText(
				() =>
					`${theme.bold(theme.fg("warning", "Package Updates Available"))}\n${updateInstruction()}\n${theme.fg("muted", "Packages:")}\n${packageLines}`,
				1,
				0,
			),
		);
		this.chatContainer.addChild(new DynamicBorder((text) => theme.fg("warning", text)));
		this.ui.requestRender();
	}

	/** Combine human prompts in the session and local compaction queues. */
	private getQueuedEditorPrompts(): { steering: QueuedPrompt[]; followUp: QueuedPrompt[] } {
		const queues = this.session.getQueuedUserPrompts();
		const steering = queues.steering.filter(isHumanQueuedPrompt);
		const followUp = queues.followUp.filter(isHumanQueuedPrompt);
		for (const prompt of this.compactionQueuedMessages) {
			if (!isHumanQueuedPrompt(prompt)) continue;
			(prompt.mode === "steer" ? steering : followUp).push(prompt);
		}
		return { steering, followUp };
	}

	private takeDraft(text: string, markers = this.editor.atomicMarkers): QueuedPrompt {
		const draft = readDraft(text, this.draftAttachments, markers);
		if (this.draftAttachments) {
			this.draftAttachments = undefined;
			this.editor.atomicMarkers = [];
		}
		return draft;
	}

	private updatePendingMessagesDisplay(): void {
		this.pendingSummaryContainer.clear();
		this.pendingMessagesContainer.clear();
		for (const component of this.pendingBashComponents) this.pendingMessagesContainer.addChild(component);
		const session = this.session;
		const submitted = session.getSubmittedSteeringPrompts().filter(isHumanQueuedPrompt);
		const { steering: steeringMessages, followUp: followUpMessages } = this.getQueuedEditorPrompts();
		const unsent = rejectedPrompts(this.editorSubmissions);
		if (!submitted.length && !steeringMessages.length && !followUpMessages.length && !unsent.length) return;
		const fullscreen = this.renderer.mode === "fullscreen";
		populatePendingQueue(fullscreen ? this.pendingSummaryContainer : undefined, this.pendingMessagesContainer, {
			submitted,
			steering: steeringMessages,
			followUp: followUpMessages,
			unsent,
			dequeueKey: this.getAppKeyDisplay("app.message.dequeue"),
			interruptKey: this.getAppKeyDisplay("app.interrupt"),
			onRestore: fullscreen
				? () => {
						// The pressed row can outlive a queue update while its mouse gesture is in flight.
						if (this.session !== session) return;
						const { steering, followUp } = this.getQueuedEditorPrompts();
						const rejected = rejectedPrompts(this.editorSubmissions);
						if (
							!sameQueuedPrompts(steeringMessages, steering) ||
							!sameQueuedPrompts(followUpMessages, followUp) ||
							rejected.length !== unsent.length ||
							rejected.some((prompt, index) => prompt !== unsent[index])
						)
							return;
						this.handleDequeue();
						this.ui.setFocus(this.editor);
					}
				: undefined,
		});
	}

	private restoreQueuedMessagesToEditor(options?: { abort?: boolean }): number {
		if (options?.abort) this.options?.managedRestart?.interrupt();
		const { steering, followUp } = this.getQueuedEditorPrompts();
		this.session.clearQueue("user");
		this.compactionQueuedMessages = this.compactionQueuedMessages.filter((prompt) => !isHumanQueuedPrompt(prompt));
		for (const submission of this.editorSubmissions) {
			if (!options?.abort && submission.kind !== "rejected") continue;
			const { prompt } = submission;
			if (isHumanQueuedPrompt(prompt)) {
				(prompt.mode === "steer" ? steering : followUp).push(prompt);
			}
			submission.kind = "recovered";
			this.editorSubmissions.delete(submission);
		}
		const allQueued = [...steering, ...followUp];
		if (allQueued.length) this.prependPromptsToEditor(allQueued);
		this.updatePendingMessagesDisplay();
		if (options?.abort) {
			void this.session.abort((returned) => this.prependPromptsToEditor(returned));
		}
		return allQueued.length;
	}

	private prependPromptsToEditor(allQueued: QueuedPrompt[]): void {
		const currentText = this.editor.getExpandedText?.() ?? this.editor.getText();
		const current = readDraft(currentText, this.draftAttachments, this.editor.atomicMarkers);
		const prompts = [...allQueued, current];
		const combinedText = prompts
			.map((prompt) => prompt.text)
			.filter((text) => text.trim())
			.join("\n\n");
		const attachments = prompts.flatMap((prompt) => prompt.attachments ?? prompt.images ?? []);
		if (attachments.length) {
			const reserved = new Set(combinedText.match(MEDIA_MARKER));
			// Older markers can still be reached via undo. Never reassign one to another attachment.
			this.draftAttachments ??= new Map();
			const markers = this.draftAttachments;
			const labels: string[] = [];
			let id = markers.size + 1;
			for (const part of attachments) {
				let label: string;
				do {
					label = `[${part.type} #${id++}]`;
				} while (reserved.has(label) || markers.has(label));
				markers.set(label, part);
				labels.push(label);
			}
			this.editor.setText([labels.join(" "), combinedText].filter(Boolean).join("\n"));
			this.editor.atomicMarkers = labels;
		} else {
			this.editor.setText(combinedText);
		}
	}

	private async submitActiveEditorDraft(prompt: CompactionQueuedMessage): Promise<void> {
		const { text, images, attachments, mode, origin = { kind: "human" } } = prompt;
		const session = this.session;
		const editor = this.editor;
		const command = this.isExtensionCommand(text);
		editor.addToHistory?.(text);
		editor.setText("");

		// Streaming and manual compaction already have a native queue. Local buffering is
		// needed only for compaction without an active run, such as a branch summary.
		if (session.isCompacting && !session.isStreaming && !session.isManuallyCompacting && !command) {
			this.compactionQueuedMessages.push(prompt);
			this.updatePendingMessagesDisplay();
			this.showStatus("Queued message for after compaction");
			return;
		}

		const submission: EditorSubmission = { prompt, kind: "pending" };
		// A command can act before its handler returns. Escape must never offer to replay it.
		if (!command) this.editorSubmissions.add(submission);
		const reject = (error: unknown) => {
			const { kind } = submission;
			if (kind === "recovered" || kind === "rejected") return;
			submission.kind = "rejected";
			if (this.session !== session) {
				this.editorSubmissions.delete(submission);
				return;
			}
			let detail = error instanceof Error ? error.message : String(error);
			if (kind === "pending") {
				if (this.editor === editor && !editor.getText()) {
					this.editorSubmissions.delete(submission);
					this.prependPromptsToEditor([prompt]);
				} else {
					this.editorSubmissions.add(submission);
					this.updatePendingMessagesDisplay();
					const dequeue = this.getAppKeyDisplay("app.message.dequeue");
					if (dequeue) detail += ` Press ${dequeue} to recover the unsent prompt.`;
				}
			}
			this.showError(detail);
		};

		try {
			await session.prompt(text, {
				streamingBehavior: mode,
				origin,
				...promptAttachments(attachments ?? images),
				preflightResult: (result) => {
					if (submission.kind !== "pending") return;
					submission.kind = "accepted";
					this.editorSubmissions.delete(submission);
					if (result === "queued" && session.isManuallyCompacting && this.session === session) {
						this.showStatus("Queued message for after compaction");
					}
				},
				preflightRejected: reject,
			});
			this.updatePendingMessagesDisplay();
			this.ui.requestRender();
		} catch (error) {
			reject(error);
		}
	}

	private isExtensionCommand(text: string): boolean {
		if (!text.startsWith("/")) return false;

		const extensionRunner = this.session.extensionRunner;

		const spaceIndex = text.indexOf(" ");
		const commandName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
		return !!extensionRunner.getCommand(commandName);
	}

	private async flushCompactionQueue(options?: { willRetry?: boolean }): Promise<void> {
		return this.session.workingSessionGate.run(() => this._flushCompactionQueue(options));
	}

	private async _flushCompactionQueue(options?: { willRetry?: boolean }): Promise<void> {
		if (this.compactionQueuedMessages.length === 0) {
			return;
		}

		const queued = this.compactionQueuedMessages;
		this.compactionQueuedMessages = [];
		this.updatePendingMessagesDisplay();

		let next = 0;
		let restored = false;
		const restoreQueue = (error: unknown) => {
			if (restored) return;
			restored = true;
			const remaining = queued.slice(next);
			this.compactionQueuedMessages = [...remaining, ...this.compactionQueuedMessages];
			this.updatePendingMessagesDisplay();
			this.showError(
				`Failed to send queued message${remaining.length > 1 ? "s" : ""}: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		};

		let promptRun: Promise<void> | undefined;
		try {
			for (; next < queued.length; next++) {
				const message = queued[next];
				const media = message.attachments ?? message.images;
				const origin = message.origin ?? { kind: "human" };
				if (this.isExtensionCommand(message.text)) {
					await this.session.prompt(message.text, { origin });
				} else if (!options?.willRetry && !promptRun) {
					const accepted = Promise.withResolvers<void>();
					promptRun = this.session.prompt(message.text, {
						streamingBehavior: message.mode,
						origin,
						...promptAttachments(media),
						preflightResult: () => accepted.resolve(),
					});
					// Wait for handoff, not for the full run, before queueing the rest.
					await Promise.race([accepted.promise, promptRun]);
				} else if (message.mode === "followUp") {
					await this.session.followUp(message.text, media, { origin });
				} else {
					await this.session.steer(message.text, media, { origin });
				}
			}
			this.updatePendingMessagesDisplay();
		} catch (error) {
			restoreQueue(error);
		}
		// A run may fail after handoff. Wait until the queue handoff above settles so
		// restoring cannot also copy a message whose enqueue is still in flight.
		void promptRun?.catch(restoreQueue);
	}

	/** Move pending bash components from pending area to chat */
	private flushPendingBashComponents(): void {
		for (const component of this.pendingBashComponents) {
			this.pendingMessagesContainer.removeChild(component);
			this.chatContainer.addChild(component);
		}
		this.pendingBashComponents = [];
	}

	// =========================================================================
	// Selectors
	// =========================================================================

	private disposeActiveSelector(): void {
		const dispose = this.activeSelectorDispose;
		this.activeSelectorToken = undefined;
		this.activeSelectorDispose = undefined;
		dispose?.();
	}

	/**
	 * Shows a selector component in place of the editor.
	 * @param create Factory that receives a `done` callback and returns the component and focus target
	 */
	private showSelector(
		create: (done: () => void) => { component: Component; focus: Component; dispose?: () => void },
	): void {
		const token = {};
		let dispose: (() => void) | undefined;
		const done = () => {
			dispose?.();
			if (this.activeSelectorToken !== token) return;
			this.activeSelectorToken = undefined;
			this.activeSelectorDispose = undefined;
			// A command can open a selector over an extension question, not just the editor.
			this.showTopExtensionDialog();
		};
		const created = create(done);
		dispose = created.dispose;
		this.disposeActiveSelector();
		this.activeSelectorToken = token;
		this.activeSelectorDispose = dispose;
		this.editorContainer.clear();
		this.editorContainer.addChild(created.component);
		this.ui.setFocus(created.focus);
		this.ui.requestRender();
	}

	private showSettingsSelector(): void {
		this.showSelector((done) => {
			let selector: SettingsSelectorComponent | undefined;
			const defaultProvider = this.settingsManager.getDefaultProvider();
			const defaultModelId = this.settingsManager.getDefaultModel();
			const defaultModel = defaultProvider && defaultModelId ? `${defaultProvider}/${defaultModelId}` : "not set";
			selector = new SettingsSelectorComponent(
				{
					autoCompact: this.session.autoCompactionEnabled,
					defaultModel,
					currentModel: this.session.model,
					availableDefaultModels: this.session.modelRuntime.getAvailableSnapshot(),
					showImages: this.settingsManager.getShowImages(),
					imageWidthCells: this.settingsManager.getImageWidthCells(),
					compactView: this.compactView,
					autoResizeImages: this.settingsManager.getImageAutoResize(),
					blockImages: this.settingsManager.getBlockImages(),
					enableSkillCommands: this.settingsManager.getEnableSkillCommands(),
					steeringMode: this.session.steeringMode,
					followUpMode: this.session.followUpMode,
					transport: this.settingsManager.getTransport(),
					sessionShareDestination: this.settingsManager.getSessionShareDestination(),
					httpIdleTimeoutMs: this.settingsManager.getHttpIdleTimeoutMs(),
					cacheWarmingMode: this.settingsManager.getCacheWarmingMode(),
					thinkingLevel: this.settingsManager.getDefaultThinkingLevel() ?? DEFAULT_THINKING_LEVEL,
					availableThinkingLevels: [...THINKING_LEVEL_OPTIONS],
					modelThinkingLevels: this.settingsManager.getAllModelThinkingLevels(),
					currentTheme: this.themeController.getThemeSelection() || SYSTEM_THEME_NAME,
					terminalTheme: this.themeController.getTerminalTheme(),
					availableThemes: getAvailableThemes(),
					hideThinkingBlock: this.hideThinkingBlock,
					mermaidRenderingMode: this.settingsManager.getMermaidRenderingMode(),
					showLinkUrls: this.settingsManager.getShowLinkUrls(),
					collapseChangelog: this.settingsManager.getCollapseChangelog(),
					doubleEscapeAction: this.settingsManager.getDoubleEscapeAction(),
					treeFilterMode: this.settingsManager.getTreeFilterMode(),
					showHardwareCursor: this.settingsManager.getShowHardwareCursor(),
					defaultProjectTrust: this.settingsManager.getDefaultProjectTrust(),
					editorPaddingX: this.settingsManager.getEditorPaddingX(),
					outputPad: this.settingsManager.getOutputPad(),
					autocompleteMaxVisible: this.settingsManager.getAutocompleteMaxVisible(),
					quietStartup: this.settingsManager.getQuietStartup(),
					clearOnShrink: this.settingsManager.getClearOnShrink(),
					showTerminalProgress: this.settingsManager.getShowTerminalProgress(),
					tuiMode: this.ui.mode,
					fullscreenExitOutput: this.settingsManager.getFullscreenExitOutput(),
					fullscreenScrollbar: this.settingsManager.getFullscreenScrollbar(),
					fullscreenCopyOnSelect: this.settingsManager.getFullscreenCopyOnSelect(),
					fullscreenWheelScrollLines: this.settingsManager.getFullscreenWheelScrollLines(),
					warnings: this.settingsManager.getWarnings(),
					notices: this.settingsManager.getNotices(),
				},
				{
					onAutoCompactChange: (enabled) => {
						this.session.setAutoCompactionEnabled(enabled);
						this.footer.setAutoCompactEnabled(enabled);
					},
					onShowImagesChange: (enabled) => {
						this.settingsManager.setShowImages(enabled);
						for (const child of this.chatContainer.children) {
							if (
								child instanceof ToolExecutionComponent ||
								child instanceof CustomMessageComponent ||
								child instanceof UserMessageComponent ||
								child instanceof AssistantMessageComponent
							) {
								child.setShowImages(enabled);
							}
						}
						this.ui.requestRender();
					},
					onImageWidthCellsChange: (width) => {
						this.settingsManager.setImageWidthCells(width);
						for (const child of this.chatContainer.children) {
							if (
								child instanceof ToolExecutionComponent ||
								child instanceof CustomMessageComponent ||
								child instanceof UserMessageComponent ||
								child instanceof AssistantMessageComponent
							) {
								child.setImageWidthCells(width);
							}
						}
						this.ui.requestRender();
					},
					onAutoResizeImagesChange: (enabled) => {
						this.settingsManager.setImageAutoResize(enabled);
					},
					onBlockImagesChange: (blocked) => {
						this.settingsManager.setBlockImages(blocked);
					},
					onEnableSkillCommandsChange: (enabled) => {
						this.settingsManager.setEnableSkillCommands(enabled);
						this.setupAutocompleteProvider();
					},
					onSteeringModeChange: (mode) => {
						this.session.setSteeringMode(mode);
					},
					onFollowUpModeChange: (mode) => {
						this.session.setFollowUpMode(mode);
					},
					onTransportChange: (transport) => {
						this.settingsManager.setTransport(transport);
						this.session.agent.transport = transport;
					},
					onSessionShareDestinationChange: (destination) => {
						this.settingsManager.setSessionShareDestination(destination);
					},
					onHttpIdleTimeoutMsChange: (timeoutMs) => {
						this.settingsManager.setHttpIdleTimeoutMs(timeoutMs);
						configureHttpDispatcher(timeoutMs);
						this.showStatus(`HTTP idle timeout: ${formatHttpIdleTimeoutMs(timeoutMs)}`);
					},
					onCacheWarmingModeChange: (mode) => {
						this.session.setCacheWarmingMode(mode);
						this.showStatus(`Cache warming: ${mode}`);
					},
					onModelThinkingLevelChange: (provider, modelId, level) => {
						this.settingsManager.setModelThinkingLevel(provider, modelId, level);
						// If the override is for the current model, apply it to the session too
						const current = this.session.model;
						if (current && current.provider === provider && current.id === modelId) {
							this.session.setThinkingLevel(level);
							this.footer.invalidate();
							this.updateEditorBorderColor();
						}
					},
					onModelThinkingLevelRemove: (provider, modelId) => {
						this.settingsManager.removeModelThinkingLevel(provider, modelId);
						// If the override was for the current model, revert to global default
						const current = this.session.model;
						if (current && current.provider === provider && current.id === modelId) {
							const globalDefault = this.settingsManager.getDefaultThinkingLevel() ?? DEFAULT_THINKING_LEVEL;
							this.session.setThinkingLevel(globalDefault);
							this.footer.invalidate();
							this.updateEditorBorderColor();
						}
					},
					onThemeChange: (themeSetting) => {
						this.settingsManager.setTheme(themeSetting);
						this.themeController.setThemeSetting(themeSetting);
					},
					onThemePreview: (themeName) => this.themeController.preview(themeName),
					onCompactViewChange: (compactView) => this.setCompactView(compactView),
					onHideThinkingBlockChange: (hidden) => {
						this.hideThinkingBlock = hidden;
						this.settingsManager.setHideThinkingBlock(hidden);
						this.updateThinkingBlockVisibility();
					},
					onMermaidRenderingModeChange: (mode) => {
						this.settingsManager.setMermaidRenderingMode(mode);
						this.chatContainer.invalidate();
						this.ui.requestRender();
					},
					onShowLinkUrlsChange: (show) => {
						this.settingsManager.setShowLinkUrls(show);
						// Rendered messages hold the Markdown theme they were created with.
						this.rebuildChatFromMessages();
					},
					onCollapseChangelogChange: (collapsed) => {
						this.settingsManager.setCollapseChangelog(collapsed);
					},
					onQuietStartupChange: (quiet) => {
						this.settingsManager.setQuietStartup(quiet);
					},
					onDefaultProjectTrustChange: (defaultProjectTrust) => {
						this.settingsManager.setDefaultProjectTrust(defaultProjectTrust);
					},
					onDoubleEscapeActionChange: (action) => {
						this.settingsManager.setDoubleEscapeAction(action);
					},
					onTreeFilterModeChange: (mode) => {
						this.settingsManager.setTreeFilterMode(mode);
					},
					onShowHardwareCursorChange: (enabled) => {
						this.settingsManager.setShowHardwareCursor(enabled);
						this.ui.setShowHardwareCursor(enabled);
					},
					onEditorPaddingXChange: (padding) => {
						this.settingsManager.setEditorPaddingX(padding);
						this.defaultEditor.setPaddingX(padding);
						if (this.editor !== this.defaultEditor && this.editor.setPaddingX !== undefined) {
							this.editor.setPaddingX(padding);
						}
					},
					onOutputPadChange: (padding) => {
						this.settingsManager.setOutputPad(padding);
						this.outputPad = padding;
						for (const container of [this.chatContainer, this.pendingMessagesContainer]) {
							for (const child of container.children) {
								if ("setOutputPad" in child && typeof child.setOutputPad === "function") {
									child.setOutputPad(padding);
								}
							}
						}
						this.ui.requestRender();
					},
					onAutocompleteMaxVisibleChange: (maxVisible) => {
						this.settingsManager.setAutocompleteMaxVisible(maxVisible);
						this.defaultEditor.setAutocompleteMaxVisible(maxVisible);
						if (this.editor !== this.defaultEditor && this.editor.setAutocompleteMaxVisible !== undefined) {
							this.editor.setAutocompleteMaxVisible(maxVisible);
						}
					},
					onClearOnShrinkChange: (enabled) => {
						this.settingsManager.setClearOnShrink(enabled);
						this.ui.setClearOnShrink(enabled);
						if (!enabled && !this.activeStatusIndicator) {
							this.statusContainer.clear();
						}
					},
					onShowTerminalProgressChange: (enabled) => {
						this.settingsManager.setShowTerminalProgress(enabled);
					},
					onTuiModeChange: (mode) => {
						if (!this.switchTuiMode(mode)) {
							selector?.getSettingsList().updateValue("tui-mode", this.ui.mode);
							this.showStatus("Close active overlays before changing TUI mode");
							return;
						}
						this.settingsManager.setTuiMode(mode);
						if (!this.activeStatusIndicator) this.statusContainer.clear();
						this.showStatus(`TUI mode: ${mode}`);
					},
					onFullscreenExitOutputChange: (output) => {
						this.settingsManager.setFullscreenExitOutput(output);
					},
					onFullscreenScrollbarChange: (mode) => {
						this.settingsManager.setFullscreenScrollbar(mode);
						this.applyFullscreenScrollbarSetting();
					},
					onFullscreenCopyOnSelectChange: (enabled) => {
						this.settingsManager.setFullscreenCopyOnSelect(enabled);
						if (this.renderer instanceof TuiAltScreen) this.renderer.setCopyOnSelect(enabled);
					},
					onFullscreenWheelScrollLinesChange: (lines) => {
						this.settingsManager.setFullscreenWheelScrollLines(lines);
						if (this.renderer instanceof TuiAltScreen) this.renderer.setWheelScrollLines(lines);
					},
					onWarningsChange: (warnings) => {
						this.settingsManager.setWarnings(warnings);
					},
					onNoticeChange: (key, shown) => {
						this.settingsManager.setNotice(key, shown);
						// Cache miss, cache warming and compaction notices are derived when the transcript renders.
						this.rebuildChatFromMessages();
					},
					onCancel: () => {
						done();
						this.ui.requestRender();
					},
				},
			);
			return { component: selector, focus: selector.getSettingsList() };
		});
	}

	private handleThinkingCommand(searchTerm?: string): SlashCommandResult {
		const availableLevels = this.session.getAvailableThinkingLevels();
		if (!searchTerm) {
			this.showThinkingSelector();
			return { kind: "interactive" };
		}

		const normalized = searchTerm.trim().toLowerCase();
		const level = availableLevels.find((candidate) => candidate.toLowerCase() === normalized);
		if (!level) {
			this.showError(`Unknown thinking level "${searchTerm}". Available levels: ${availableLevels.join(", ")}.`);
			return { kind: "rejected", detail: `Available thinking levels: ${availableLevels.join(", ")}.` };
		}

		return this.selectThinkingLevel(level, false);
	}

	private showThinkingStatus(level: ThinkingLevel, persist: boolean): string {
		const detail = this.session.persistent
			? `Persistent mode is on (fixed thinking paused until /persistent off; fallback set to ${level})`
			: persist
				? `Default thinking level: ${level}`
				: `Thinking level: ${level}`;
		this.showStatus(detail);
		return detail;
	}

	private selectThinkingLevel(level: ThinkingLevel, persist: boolean): SlashCommandResult {
		try {
			this.session.setThinkingLevel(level, { persist });
			this.footer.invalidate();
			this.updateEditorBorderColor();
			return { kind: "applied", detail: this.showThinkingStatus(level, persist) };
		} catch (error) {
			this.showError(error instanceof Error ? error.message : String(error));
			return { kind: "rejected", detail: "Could not change the thinking level." };
		}
	}

	private showThinkingSelector(): void {
		this.showSelector((done) => {
			const selectLevel = (level: ThinkingLevel, persist: boolean) => {
				this.selectThinkingLevel(level, persist);
				done();
			};
			const selector = new ThinkingSelectorComponent(
				this.session.thinkingLevel ?? DEFAULT_THINKING_LEVEL,
				this.session.getAvailableThinkingLevels(),
				(level) => selectLevel(level, false),
				() => {
					done();
					this.ui.requestRender();
				},
				(level) => selectLevel(level, true),
				this.settingsManager.getDefaultThinkingLevel() ?? DEFAULT_THINKING_LEVEL,
			);
			return { component: selector, focus: selector };
		});
	}

	private async handleModelCommand(searchTerm?: string): Promise<SlashCommandResult> {
		if (!searchTerm) {
			this.showModelSelector();
			return { kind: "interactive" };
		}

		const session = this.session;
		const runner = session.extensionRunner;
		const model = await this.findExactModelMatch(searchTerm);
		if (runner.isRetiring || session !== this.session || this.runtimeExiting) return { kind: "rejected" };
		if (model) {
			try {
				await session.setModel(model, { persist: false });
				if (!runner.isRetiring && session === this.session) {
					this.footer.invalidate();
					this.updateEditorBorderColor();
					this.showStatus(`Model: ${model.id}`);
					void this.maybeWarnAboutAnthropicSubscriptionAuth(model);
				}
				return { kind: "applied", detail: `Model: ${model.provider}/${model.id}` };
			} catch (error) {
				if (runner.isRetiring || session !== this.session) return { kind: "rejected" };
				this.showError(error instanceof Error ? error.message : String(error));
				return { kind: "rejected", detail: "Could not switch models." };
			}
		}

		this.showModelSelector(searchTerm);
		return { kind: "interactive" };
	}

	private async findExactModelMatch(searchTerm: string): Promise<Model<any> | undefined> {
		const cachedModels =
			this.session.scopedModels.length > 0
				? this.session.scopedModels.map((scoped) => scoped.model)
				: [...this.session.modelRuntime.getAvailableSnapshot()];
		const cachedMatch = findExactModelReferenceMatch(searchTerm, cachedModels);
		if (cachedMatch || this.session.scopedModels.length > 0) return cachedMatch;

		this.showStatus("Refreshing model catalogs…");
		const controller = new AbortController();
		let timedOut = false;
		const timeout = setTimeout(() => {
			timedOut = true;
			controller.abort();
		}, 15_000);
		try {
			const result = await refreshModelCatalogs(this.session.modelRuntime, controller.signal);
			if (result.aborted && timedOut) {
				this.showWarning("Model refresh timed out; searching cached models.");
			} else if (result.errors.size > 0) {
				this.showWarning(`Could not refresh ${[...result.errors.keys()].join(", ")}; searching cached models.`);
			}
		} catch (error) {
			this.showWarning(
				timedOut
					? "Model refresh timed out; searching cached models."
					: `Could not refresh model catalogs: ${error instanceof Error ? error.message : String(error)}`,
			);
		} finally {
			clearTimeout(timeout);
		}
		return findExactModelReferenceMatch(searchTerm, [...this.session.modelRuntime.getAvailableSnapshot()]);
	}

	/** Update the footer's available provider count from the current snapshot without refreshing catalogs. */
	private updateAvailableProviderCount(): void {
		const models =
			this.session.scopedModels.length > 0
				? this.session.scopedModels.map((scoped) => scoped.model)
				: this.session.modelRuntime.getAvailableSnapshot();
		const uniqueProviders = new Set(models.map((model) => model.provider));
		this.footerDataProvider.setAvailableProviderCount(uniqueProviders.size);
	}

	private async maybeWarnAboutAnthropicSubscriptionAuth(
		model: Model<any> | undefined = this.session.model,
	): Promise<void> {
		if (this.settingsManager.getWarnings().anthropicExtraUsage === false) {
			return;
		}
		if (this.anthropicSubscriptionWarningShown) {
			return;
		}
		if (!model || model.provider !== "anthropic") {
			return;
		}

		try {
			if ((await this.session.modelRuntime.checkAuth("anthropic"))?.type === "oauth") {
				this.anthropicSubscriptionWarningShown = true;
				this.showWarning(ANTHROPIC_SUBSCRIPTION_AUTH_WARNING);
				return;
			}
			const apiKey = (await this.session.modelRuntime.getAuth(model.provider))?.auth.apiKey;
			if (!isAnthropicSubscriptionAuthKey(apiKey)) {
				return;
			}
			this.anthropicSubscriptionWarningShown = true;
			this.showWarning(ANTHROPIC_SUBSCRIPTION_AUTH_WARNING);
		} catch {
			// Ignore auth lookup failures for warning-only checks.
		}
	}

	private static cancelEmptySessionResumeHint(target: InteractiveMode): void {
		target.emptySessionResumeHintController?.abort();
		target.emptySessionResumeHintController = undefined;
	}

	private async maybeShowEmptySessionResumeHint(): Promise<void> {
		InteractiveMode.cancelEmptySessionResumeHint(this);
		if (this.options.initialMessage !== undefined || (this.options.initialMessages?.length ?? 0) > 0) {
			return;
		}
		if (!this.sessionManager.isPersisted() || hasSessionConversation(this.sessionManager)) {
			return;
		}
		const initialSessionId = this.sessionManager.getSessionId();
		const initialSessionFile = this.sessionManager.getSessionFile();
		const controller = new AbortController();
		this.emptySessionResumeHintController = controller;
		let sessions: SessionInfo[];
		try {
			sessions = await SessionManager.listSummaries(
				this.sessionManager.getCwd(),
				this.sessionManager.getCustomSessionDir(),
				undefined,
				controller.signal,
				{ agentDir: this.sessionManager.getAgentDir() },
			);
		} catch {
			return;
		} finally {
			if (this.emptySessionResumeHintController === controller) {
				this.emptySessionResumeHintController = undefined;
			}
		}
		if (
			controller.signal.aborted ||
			this.isShuttingDown ||
			!this.isInitialized ||
			this.session.isStreaming ||
			this.sessionManager.getSessionId() !== initialSessionId ||
			hasSessionConversation(this.sessionManager) ||
			(this.pendingUserInputs?.length ?? 0) > 0 ||
			(this.editor?.getText?.().trim().length ?? 0) > 0
		) {
			return;
		}
		const previousSessions = sessions.filter(
			(session) =>
				session.id !== initialSessionId && session.path !== initialSessionFile && session.messageCount > 0,
		);
		const hint = formatEmptySessionResumeHint(previousSessions);
		if (!hint) return;
		this.chatContainer.addChild(new Spacer(1));
		addChatActivity(this.chatContainer, new ThemedText(() => theme.fg("dim", hint), 1, 0));
		this.ui.requestRender();
	}

	private maybeSaveImplicitProjectTrustAfterReload(): boolean {
		const cwd = this.sessionManager.getCwd();
		if (this.autoTrustOnReloadCwd !== cwd) {
			return false;
		}
		if (!this.settingsManager.isProjectTrusted() || !hasTrustRequiringProjectResources(cwd)) {
			return false;
		}

		const trustStore = new ProjectTrustStore(this.runtimeHost.services.agentDir);
		try {
			if (trustStore.get(cwd) !== null) {
				this.autoTrustOnReloadCwd = undefined;
				return false;
			}
			trustStore.set(cwd, true);
			this.autoTrustOnReloadCwd = undefined;
			return true;
		} catch (error) {
			this.showWarning(
				`Could not save project trust after reload: ${error instanceof Error ? error.message : String(error)}`,
			);
			return false;
		}
	}

	private showTrustSelector(): void {
		const cwd = this.sessionManager.getCwd();
		const trustStore = new ProjectTrustStore(this.runtimeHost.services.agentDir);
		const savedDecision = trustStore.getEntry(cwd);
		this.showSelector((done) => {
			const selector = new TrustSelectorComponent({
				cwd,
				savedDecision,
				projectTrusted: this.settingsManager.isProjectTrusted(),
				onSelect: (selection) => {
					trustStore.setMany(selection.updates);
					done();
					this.showStatus(
						`Saved trust decision: ${selection.trusted ? "trusted" : "untrusted"}. Restart ${APP_NAME} for this to take effect.`,
					);
				},
				onCancel: () => {
					done();
					this.ui.requestRender();
				},
			});
			return { component: selector, focus: selector };
		});
	}

	private showModelSelector(initialSearchInput?: string): void {
		this.showSelector((done) => {
			const selectModel = async (model: Model<any>, persist: boolean) => {
				try {
					await this.session.setModel(model, { persist });
					this.updateAvailableProviderCount();
					this.footer.invalidate();
					this.updateEditorBorderColor();
					done();
					this.showStatus(persist ? `Default model: ${model.provider}/${model.id}` : `Model: ${model.id}`);
					void this.maybeWarnAboutAnthropicSubscriptionAuth(model);
				} catch (error) {
					done();
					this.showError(error instanceof Error ? error.message : String(error));
				}
			};
			const defaultProvider = this.settingsManager.getDefaultProvider();
			const defaultModel = this.settingsManager.getDefaultModel();
			const selector = new ModelSelectorComponent(
				this.ui,
				this.session.model,
				this.session.modelRuntime,
				this.session.scopedModels,
				(model) => selectModel(model, false),
				() => {
					done();
					this.ui.requestRender();
				},
				initialSearchInput,
				(model) => selectModel(model, true),
				defaultProvider && defaultModel ? { provider: defaultProvider, id: defaultModel } : undefined,
			);
			return { component: selector, focus: selector, dispose: () => selector.dispose() };
		});
	}

	private showModelsSelector(): void {
		let availableModels = [...this.session.modelRuntime.getAvailableSnapshot()];
		let availableModelIds = new Set(availableModels.map((model) => `${model.provider}/${model.id}`));
		const configuredPatterns = this.settingsManager.getEnabledModels();
		const sessionScopedModels = this.session.scopedModels;
		const configuredEnabledIds = (models: readonly Model<any>[]): string[] | null => {
			if (!configuredPatterns?.length) return null;
			const resolved = resolveModelScopeFromModels(configuredPatterns, models);
			const ids = resolved.scopedModels.map((scoped) => `${scoped.model.provider}/${scoped.model.id}`);
			for (const diagnostic of resolved.diagnostics) {
				if (diagnostic.code === "no-match" && !ids.includes(diagnostic.pattern)) ids.push(diagnostic.pattern);
			}
			return ids;
		};

		let currentEnabledIds =
			sessionScopedModels.length > 0
				? sessionScopedModels.map((scoped) => `${scoped.model.provider}/${scoped.model.id}`)
				: configuredEnabledIds(availableModels);
		let selectionChanged = false;

		const updateSessionModels = (enabledIds: string[] | null): void => {
			currentEnabledIds = enabledIds === null ? null : [...enabledIds];
			const hasEnabledAvailableModel = enabledIds?.some((id) => availableModelIds.has(id)) ?? false;
			const allAvailableModelsEnabled =
				enabledIds !== null && [...availableModelIds].every((id) => enabledIds.includes(id));
			if (enabledIds && hasEnabledAvailableModel && !allAvailableModelsEnabled) {
				const newScopedModels = resolveModelScopeFromModels(enabledIds, availableModels).scopedModels;
				this.session.setScopedModels(
					newScopedModels.map((scoped) => ({
						model: scoped.model,
						thinkingLevel: scoped.thinkingLevel,
					})),
				);
			} else {
				this.session.setScopedModels([]);
			}
			this.updateAvailableProviderCount();
			this.ui.requestRender();
		};

		this.showSelector((done) => {
			let disposed = false;
			let timedOut = false;
			const controller = new AbortController();
			const timeout = setTimeout(() => {
				timedOut = true;
				controller.abort();
			}, 15_000);
			const selector = new ScopedModelsSelectorComponent(
				{
					allModels: availableModels,
					enabledModelIds: currentEnabledIds,
					refreshStatus: "Refreshing model catalogs…",
				},
				{
					onChange: (enabledIds) => {
						selectionChanged = true;
						updateSessionModels(enabledIds);
					},
					onPersist: (enabledIds) => {
						const allEnabled =
							enabledIds !== null &&
							enabledIds.length === availableModels.length &&
							enabledIds.every((id) => availableModelIds.has(id));
						const newPatterns = enabledIds === null || allEnabled ? undefined : enabledIds;
						this.settingsManager.setEnabledModels(newPatterns ? [...newPatterns] : undefined);
						this.showStatus("Model selection saved to settings");
					},
					onCancel: () => {
						done();
						this.ui.requestRender();
					},
				},
			);
			void refreshModelCatalogs(this.session.modelRuntime, controller.signal)
				.then((result) => {
					if (disposed) return;
					availableModels = [...this.session.modelRuntime.getAvailableSnapshot()];
					availableModelIds = new Set(availableModels.map((model) => `${model.provider}/${model.id}`));
					if (!selectionChanged && sessionScopedModels.length === 0) {
						currentEnabledIds = configuredEnabledIds(availableModels);
						selector.updateModels(availableModels, currentEnabledIds);
					} else {
						selector.updateModels(availableModels);
					}
					if (currentEnabledIds !== null) updateSessionModels(currentEnabledIds);
					if (result.aborted && timedOut) {
						selector.setRefreshStatus("Model refresh timed out; showing cached models.", "warning");
					} else if (result.errors.size > 0) {
						selector.setRefreshStatus(
							`Could not refresh ${[...result.errors.keys()].join(", ")}; showing cached models.`,
							"warning",
						);
					} else {
						selector.setRefreshStatus("Model catalogs refreshed.", "success");
					}
					this.ui.requestRender();
				})
				.catch((error: unknown) => {
					if (disposed) return;
					selector.setRefreshStatus(
						timedOut
							? "Model refresh timed out; showing cached models."
							: `Could not refresh model catalogs: ${error instanceof Error ? error.message : String(error)}`,
						"warning",
					);
					this.ui.requestRender();
				})
				.finally(() => clearTimeout(timeout));
			return {
				component: selector,
				focus: selector,
				dispose: () => {
					disposed = true;
					clearTimeout(timeout);
					controller.abort();
				},
			};
		});
	}

	private async forkSession(
		entryId: string,
		options?: Parameters<ExtensionCommandContext["fork"]>[1],
	): Promise<{ cancelled: boolean }> {
		const result = await this.runtimeHost.fork(entryId, options);
		if (!result.cancelled && this.setSessionEditorText(result.selectedText ?? "")) {
			this.showStatus("Forked to new session");
		}
		return { cancelled: result.cancelled };
	}

	private showUserMessageSelector(): void {
		const userMessages = this.session.getUserMessagesForForking();

		if (userMessages.length === 0) {
			this.showStatus("No messages to fork from");
			return;
		}

		const initialSelectedId = userMessages[userMessages.length - 1]?.entryId;

		this.showSelector((done) => {
			const selector = new UserMessageSelectorComponent(
				userMessages.map((m) => ({ id: m.entryId, text: m.text })),
				async (entryId) => {
					done();
					try {
						const result = await this.forkSession(entryId);
						if (result.cancelled) this.ui.requestRender();
					} catch (error: unknown) {
						this.showError(error instanceof Error ? error.message : String(error));
					}
				},
				() => {
					done();
					this.ui.requestRender();
				},
				initialSelectedId,
			);
			return { component: selector, focus: selector.getMessageList() };
		});
	}

	private async handleCloneCommand(source: "editor" | "extension"): Promise<void> {
		const leafId = this.sessionManager.getLeafId();
		if (!leafId) {
			this.showStatus("Nothing to clone yet");
			return;
		}

		try {
			const result = await this.runtimeHost.fork(leafId, { position: "at" });
			if (result.cancelled) {
				this.ui.requestRender();
				return;
			}

			if (source === "extension" || this.setSessionEditorText("")) this.showStatus("Cloned to new session");
		} catch (error: unknown) {
			this.showError(error instanceof Error ? error.message : String(error));
		}
	}

	private restoreTreeEditorText(entry: SessionEntry | undefined, text: string | undefined): void {
		if (
			entry?.type === "message" &&
			entry.message.role === "user" &&
			entry.message.origin?.kind === "human" &&
			text &&
			!this.editor.getText().trim()
		) {
			this.editor.setText(text);
		}
	}

	private showTreeSelector(initialSelectedId?: string): void {
		const tree = this.sessionManager.getTree({ images: "defer" });
		const realLeafId = this.sessionManager.getLeafId();
		const initialFilterMode = this.settingsManager.getTreeFilterMode();

		if (tree.length === 0) {
			this.showStatus("No entries in session");
			return;
		}

		this.showSelector((done) => {
			const selector = new TreeSelectorComponent(
				tree,
				realLeafId,
				this.ui.terminal.rows,
				async (entryId) => {
					// Selecting the current leaf is a no-op (already there), unless it is a user or custom message,
					// which moves the leaf to its parent.
					const entry = this.sessionManager.getEntry(entryId);
					if (
						entryId === this.sessionManager.getLeafId() &&
						entry &&
						resolveTreeNavigationTarget(entry).newLeafId === entryId
					) {
						done();
						this.showStatus("Already at this point");
						return;
					}

					// Ask about summarization
					done(); // Close selector first
					const signal = this.dialogSignal;

					// Loop until user makes a complete choice or cancels to tree
					let wantsSummary = false;
					let customInstructions: string | undefined;

					// Check if we should skip the prompt (user preference to always default to no summary)
					if (!this.settingsManager.getBranchSummarySkipPrompt()) {
						while (true) {
							const summaryChoice = await this.showExtensionSelector("Summarize branch?", [
								"No summary",
								"Summarize",
								"Summarize with custom prompt",
							]);
							if (signal?.aborted) return;

							if (summaryChoice === undefined) {
								// User pressed escape - re-show tree selector with same selection
								this.showTreeSelector(entryId);
								return;
							}

							wantsSummary = summaryChoice !== "No summary";

							if (summaryChoice === "Summarize with custom prompt") {
								customInstructions = await this.showExtensionEditor("Custom summarization instructions");
								if (signal?.aborted) return;
								if (customInstructions === undefined) {
									// User cancelled - loop back to summary selector
									continue;
								}
							}

							// User made a complete choice
							break;
						}
					}

					// The user committed to navigating: stop the active response first.
					if (this.session.isStreaming) {
						this.restoreQueuedMessagesToEditor();
						await this.session.abort((returned) => this.prependPromptsToEditor(returned));
					}

					// Recheck after the dialogs and streaming abort, before replacing another operation's UI.
					if (this.session.isCompacting) {
						this.showError(
							"Wait for the current compaction or tree navigation to finish before navigating the session tree.",
						);
						return;
					}

					if (wantsSummary) {
						this.setEscapeOverride("branchSummary", () => this.session.abortBranchSummary());
						this.chatContainer.addChild(new Spacer(1));
						this.showStatusIndicator(new BranchSummaryStatusIndicator(this.ui));
						this.ui.requestRender();
					}

					try {
						const result = await this.session.navigateTree(entryId, {
							summarize: wantsSummary,
							customInstructions,
						});

						if (result.aborted) {
							// Summarization aborted - re-show tree selector with same selection
							this.showStatus("Branch summarization cancelled");
							this.showTreeSelector(entryId);
							return;
						}
						if (result.cancelled) {
							this.showStatus("Navigation cancelled");
							return;
						}

						// Update UI
						disposeChatContainer(
							this.chatContainer,
							this.pendingTools ? new Set(this.pendingTools.values()) : undefined,
						);
						this.lastFailedTurnComponents = [];
						this.activeRetryErrorComponents = [];
						this.renderInitialMessages();
						this.showUnsavedRows();
						this.restoreTreeEditorText(entry, result.editorText);
						this.showStatus("Navigated to selected point");
						void this.flushCompactionQueue({ willRetry: false });
					} catch (error) {
						this.showError(error instanceof Error ? error.message : String(error));
					} finally {
						if (wantsSummary) {
							this.escapeOverrides.delete("branchSummary");
							this.clearStatusIndicator("branchSummary");
						}
					}
				},
				() => {
					done();
					this.ui.requestRender();
				},
				(entryId, label) => {
					this.sessionManager.appendLabelChange(entryId, label);
					this.ui.requestRender();
				},
				initialSelectedId,
				initialFilterMode,
				this.isHiddenTool,
			);
			selector.onCopy = async (text) => {
				if (!text) {
					this.showError("Selected entry has no text to copy");
					return;
				}
				try {
					await copyToClipboard(text);
					this.showStatus("Copied selected message to clipboard");
				} catch (error) {
					this.showError(error instanceof Error ? error.message : String(error));
				}
			};
			return { component: selector, focus: selector };
		});
	}

	private showSessionSelector(): void {
		InteractiveMode.cancelEmptySessionResumeHint(this);
		this.showSelector((done) => {
			const listOptions = { agentDir: this.sessionManager.getAgentDir() };
			const selector = new SessionSelectorComponent(
				(onProgress, signal) =>
					SessionManager.listSummaries(
						this.sessionManager.getCwd(),
						this.sessionManager.getCustomSessionDir(),
						onProgress,
						signal,
						listOptions,
					),
				(onProgress, signal) =>
					SessionManager.listAllSummaries(
						this.sessionManager.getCustomSessionDir(),
						onProgress,
						signal,
						listOptions,
					),
				async (sessionPath) => {
					done();
					await this.handleResumeSession(sessionPath);
				},
				() => {
					done();
					this.ui.requestRender();
				},
				() => {
					void this.shutdown();
				},
				() => this.ui.requestRender(),
				{
					renameSession: async (sessionFilePath: string, nextName: string | undefined) => {
						const next = (nextName ?? "").trim();
						if (!next) return;
						const mgr = SessionManager.open(sessionFilePath, undefined, undefined, listOptions);
						mgr.appendSessionInfo(next);
					},
					showRenameHint: true,
					keybindings: this.keybindings,
					currentFullTextLoader: (onProgress, signal) =>
						SessionManager.list(
							this.sessionManager.getCwd(),
							this.sessionManager.getCustomSessionDir(),
							onProgress,
							signal,
							listOptions,
						),
					allFullTextLoader: (onProgress, signal) =>
						SessionManager.listAll(this.sessionManager.getCustomSessionDir(), onProgress, signal, listOptions),
				},

				this.sessionManager.getSessionFile(),
			);
			return { component: selector, focus: selector, dispose: () => selector.dispose() };
		});
	}

	private async handleResumeSession(
		sessionPath: string,
		options?: Parameters<ExtensionCommandContext["switchSession"]>[1],
	): Promise<{ cancelled: boolean }> {
		InteractiveMode.cancelEmptySessionResumeHint(this);
		const signal = this.dialogSignal;
		const handoff = sessionHandoff(options?.withSession);
		try {
			const result = await this.runtimeHost.switchSession(sessionPath, {
				withSession: handoff.withSession,
				projectTrustContextFactory: (cwd) => this.createProjectTrustContext(cwd),
			});
			if (result.cancelled) {
				return result;
			}
			this.showStatus("Resumed session");
			return result;
		} catch (error: unknown) {
			if (handoff.started) throw error;
			if (error instanceof InvalidResumeBranchError) {
				this.showError(`Failed to resume session: ${error.message}`);
				return { cancelled: true };
			}
			if (error instanceof MissingSessionCwdError) {
				const choice = await this.promptForMissingSessionCwd(error);
				if (signal?.aborted) return { cancelled: true };
				switch (choice) {
					case "continue": {
						const result = await cancelOnSettingsWriteError(
							this.runtimeHost,
							() =>
								this.runtimeHost.switchSession(sessionPath, {
									cwdOverride: error.issue.fallbackCwd,
									withSession: options?.withSession,
									projectTrustContextFactory: (cwd) => this.createProjectTrustContext(cwd),
								}),
							(error) => this.handleRuntimeReplacementError("Failed to resume session", error),
						);
						if (!result.cancelled) this.showStatus(`Resumed session in ${error.issue.fallbackCwd}`);
						return result;
					}
					case "fork":
						return this.switchToForkedSession(sessionPath, error.issue.fallbackCwd, options);
					case undefined:
						this.showStatus("Resume cancelled");
						return { cancelled: true };
				}
			}
			return this.handleRuntimeReplacementError("Failed to resume session", error);
		}
	}

	/** Fork a session whose stored cwd is gone into `cwd` and switch to the fork, like `--session <id>` from another project (#11060). */
	private async switchToForkedSession(
		sourcePath: string,
		cwd: string,
		options?: Parameters<ExtensionCommandContext["switchSession"]>[1],
	): Promise<{ cancelled: boolean }> {
		const previousSession = this.runtimeHost.session;
		const signal = this.runtimeHost.dialogSignal;
		try {
			await raceWithAbortSignal(requireSettingsWrites(previousSession.settingsManager), signal);
		} catch (error) {
			if (signal?.aborted) return { cancelled: true };
			if (!(error instanceof SettingsPersistenceError)) throw error;
			return this.handleRuntimeReplacementError("Failed to fork session", error);
		}
		if (signal?.aborted) return { cancelled: true };

		const fork = SessionManager.forkFrom(sourcePath, cwd, this.sessionManager.getCustomSessionDir(), {
			agentDir: this.sessionManager.getAgentDir(),
		});
		const forkPath = fork.getSessionFile()!;
		const forkRevision = getFileRevision(forkPath);
		const result = await cancelOnSettingsWriteError(
			this.runtimeHost,
			() =>
				this.runtimeHost.switchSession(forkPath, {
					withSession: options?.withSession,
					projectTrustContextFactory: (cwd) => this.createProjectTrustContext(cwd),
				}),
			(error) => this.handleRuntimeReplacementError("Failed to fork session", error),
		);
		if (!result.cancelled) {
			this.showStatus(`Forked into new session ${fork.getSessionId()} in ${cwd}`);
		} else if (
			this.runtimeHost.session.sessionFile !== forkPath &&
			forkRevision !== undefined &&
			getFileRevision(forkPath) === forkRevision
		) {
			// Only discard the unchanged copy this attempt created.
			fs.rmSync(forkPath, { force: true });
		}
		return result;
	}

	private getLoginProviderOptions(authType?: "oauth" | "api_key"): AuthSelectorProvider[] {
		const options: AuthSelectorProvider[] = [];
		for (const provider of this.session.modelRuntime.getProviders()) {
			const authStatus = this.session.modelRuntime.getProviderAuthStatus(provider.id);
			let status: AuthSelectorStatus | undefined;
			if (authStatus.configured) {
				const type = this.session.modelRuntime.isUsingOAuth(provider.id) ? "oauth" : "api_key";
				status = { kind: "configured", type, source: authStatus.label ?? authStatus.source };
			} else if (authStatus.source === "stored") {
				status = { kind: "unresolved" };
			}
			const subscription = provider.auth.oauth?.isSubscription === true;
			if ((!authType || authType === "oauth") && provider.auth.oauth) {
				options.push({
					id: provider.id,
					name: provider.name,
					authType: "oauth",
					method: provider.auth.oauth,
					status,
					subscription,
				});
			}
			if ((!authType || authType === "api_key") && provider.auth.apiKey) {
				options.push({
					id: provider.id,
					name: provider.name,
					authType: "api_key",
					method: provider.auth.apiKey,
					status,
					subscription,
				});
			}
		}
		// The sort is stable, so a provider's account option stays above its API key option.
		return options.sort(compareProviders);
	}

	private async getLogoutProviderOptions(): Promise<AuthSelectorProvider[]> {
		const runtime = this.session.modelRuntime;
		return (await runtime.listCredentials({ signal: AbortSignal.timeout(15_000) }))
			.map(({ providerId, type }): AuthSelectorProvider => {
				const provider = runtime.getProvider(providerId);
				return {
					id: providerId,
					name: provider?.name ?? providerId,
					authType: type,
					status: { kind: "configured", type, source: "stored credential" },
					subscription: provider?.auth.oauth?.isSubscription === true,
				};
			})
			.sort(compareProviders);
	}

	private async handleLoginCommand(
		providerRef?: string,
		source: "editor" | "extension" = "editor",
	): Promise<SlashCommandResult> {
		if (!providerRef) return this.showLoginAuthTypeSelector();

		const providerOptions = findMatchingProviders(this.getLoginProviderOptions(), providerRef);
		if (providerOptions.length === 1) {
			// The dialog opens synchronously. Report it without waiting for the user to finish signing in.
			const login = this.startProviderLogin(providerOptions[0]!);
			if (source === "editor") await login;
			else void login.catch((error: unknown) => this.showError(String(error)));
			return { kind: "interactive" };
		}

		if (providerOptions.length > 1) {
			const providerIds = new Set(providerOptions.map((provider) => provider.id));
			if (providerIds.size === 1) return this.showLoginAuthTypeSelector(providerOptions);
		}

		return this.showLoginProviderSelector(undefined, providerRef);
	}

	/** `onBack` reopens the selector the login was started from when the user cancels it. */
	private async startProviderLogin(providerOption: AuthSelectorProvider, onBack?: () => void): Promise<void> {
		return this.session.workingSessionGate.run(() => this._startProviderLogin(providerOption, onBack));
	}

	private async _startProviderLogin(providerOption: AuthSelectorProvider, onBack?: () => void): Promise<void> {
		if (providerOption.authType === "oauth") {
			await this.showLoginDialog(providerOption.id, providerOption.name, onBack);
		} else if (providerOption.method?.login) {
			await this.showApiKeyLoginDialog(providerOption.id, providerOption.name, onBack);
		} else {
			this.showAmbientAuthDialog(providerOption, onBack);
		}
	}

	private showLoginAuthTypeSelector(providerOptions?: AuthSelectorProvider[]): SlashCommandResult {
		// The top-level selector offers Radius directly, as its last option.
		const radiusOption = providerOptions
			? undefined
			: this.getLoginProviderOptions("oauth").find((provider) => provider.id === RADIUS_PROVIDER_ID);
		const radiusText = radiusOption ? `Sign in with ${radiusOption.name}` : undefined;
		const radiusLabel = radiusOption ? `${radiusText}${formatAuthSelectorProviderStatus(radiusOption)}` : undefined;
		const oauthProvider = providerOptions?.find((provider) => provider.authType === "oauth");
		const oauthLoginLabel =
			oauthProvider?.method && "loginLabel" in oauthProvider.method ? oauthProvider.method.loginLabel : undefined;
		const subscriptionLabel = oauthLoginLabel ?? "Sign in with an account";
		const apiKeyLabel = "Sign in with an API key";
		const availableAuthTypes = providerOptions
			? new Set(providerOptions.map((provider) => provider.authType))
			: new Set<AuthSelectorProvider["authType"]>(["oauth", "api_key"]);
		const options: string[] = [];
		if (availableAuthTypes.has("oauth")) {
			options.push(subscriptionLabel);
		}
		if (availableAuthTypes.has("api_key")) {
			options.push(apiKeyLabel);
		}
		if (radiusLabel) options.push(radiusLabel);

		if (options.length === 0) {
			this.showStatus("No login methods available.");
			return { kind: "handled" };
		}

		if (providerOptions && options.length === 1) {
			void this.startProviderLogin(providerOptions[0]!);
			return { kind: "interactive" };
		}

		const title = providerOptions?.[0]
			? `Select authentication method for ${providerOptions[0].name}:`
			: "Select authentication method:";
		this.showSelector((done) => {
			const onSelect = (option: string) => {
				done();
				if (radiusOption && option === radiusLabel) {
					void this.startProviderLogin(radiusOption, () => this.showLoginAuthTypeSelector());
					return;
				}
				const authType = option === subscriptionLabel ? "oauth" : "api_key";
				if (providerOptions) {
					const providerOption = providerOptions.find((provider) => provider.authType === authType);
					if (providerOption) {
						void this.startProviderLogin(providerOption, () => this.showLoginAuthTypeSelector(providerOptions));
					}
					return;
				}
				this.showLoginProviderSelector(authType);
			};
			const onCancel = () => {
				done();
				this.ui.requestRender();
			};
			const selector =
				radiusLabel && radiusText
					? createLoginMenuSelector(
							this.ui,
							title,
							options,
							{ label: radiusLabel, text: radiusText },
							onSelect,
							onCancel,
						)
					: new ExtensionSelectorComponent(title, options, onSelect, onCancel);
			return { component: selector, focus: selector, dispose: () => selector.dispose() };
		});
		return { kind: "interactive" };
	}

	private showLoginProviderSelector(
		authType?: AuthSelectorProvider["authType"],
		initialSearchInput?: string,
	): SlashCommandResult {
		const providerOptions = this.getLoginProviderOptions(authType);
		if (providerOptions.length === 0) {
			const message =
				authType === "oauth"
					? "No account providers available."
					: authType === "api_key"
						? "No API key providers available."
						: "No login providers available.";
			this.showStatus(message);
			return { kind: "handled" };
		}

		this.showSelector((done) => {
			const selector = new OAuthSelectorComponent(
				"login",
				providerOptions,
				async (providerId, selectedAuthType) => {
					done();

					const providerOption = providerOptions.find(
						(provider) => provider.id === providerId && provider.authType === selectedAuthType,
					);
					if (!providerOption) {
						return;
					}

					await this.startProviderLogin(providerOption, () =>
						this.showLoginProviderSelector(authType, initialSearchInput),
					);
				},
				() => {
					done();
					if (authType) {
						this.showLoginAuthTypeSelector();
					} else {
						this.ui.requestRender();
					}
				},
				initialSearchInput,
				this.ui,
			);
			return { component: selector, focus: selector, dispose: () => selector.dispose() };
		});
		return { kind: "interactive" };
	}

	private async showOAuthSelector(mode: "login" | "logout"): Promise<SlashCommandResult> {
		return this.session.workingSessionGate.run(() => this._showOAuthSelector(mode));
	}

	private async _showOAuthSelector(mode: "login" | "logout"): Promise<SlashCommandResult> {
		if (mode === "login") return this.showLoginAuthTypeSelector();

		const runner = this.session.extensionRunner;
		let providerOptions: AuthSelectorProvider[];
		try {
			providerOptions = await this.getLogoutProviderOptions();
		} catch (error) {
			if (runner.isRetiring) return { kind: "rejected" };
			this.showError(`Could not read stored credentials: ${error instanceof Error ? error.message : String(error)}`);
			return { kind: "rejected", detail: "Could not read stored credentials." };
		}
		if (runner.isRetiring) return { kind: "rejected" };
		if (providerOptions.length === 0) {
			this.showStatus(
				"No stored credentials to remove. /logout only removes credentials saved by /login; environment variables and models.json config are unchanged.",
			);
			return { kind: "handled" };
		}

		this.showSelector((done) => {
			const selector = new OAuthSelectorComponent(
				mode,
				providerOptions,
				this.asWorkingSessionActivity(async (providerId: string) => {
					done();

					const providerOption = providerOptions.find((provider) => provider.id === providerId);
					if (!providerOption) {
						return;
					}

					try {
						await this.session.modelRuntime.logout(providerOption.id, {
							signal: AbortSignal.timeout(15_000),
						});
						await this.updateAvailableProviderCount();
						const message =
							providerOption.authType === "oauth"
								? `Logged out of ${providerOption.name}`
								: `Removed stored API key for ${providerOption.name}. Environment variables and models.json config are unchanged.`;
						this.showStatus(message);
					} catch (error: unknown) {
						const message = error instanceof Error ? error.message : String(error);
						this.showError(
							error instanceof CredentialSynchronizationError
								? `Credentials removed for ${providerOption.name}, but local model state could not be synchronized: ${message}`
								: `Logout failed: ${message}`,
						);
					}
				}),
				() => {
					done();
					this.ui.requestRender();
				},
				undefined,
				this.ui,
			);
			return { component: selector, focus: selector, dispose: () => selector.dispose() };
		});
		return { kind: "interactive" };
	}

	private async completeProviderAuthentication(
		providerId: string,
		providerName: string,
		authType: "oauth" | "api_key",
		previousModel: Model<any> | undefined,
	): Promise<void> {
		const actionLabel =
			authType === "oauth"
				? (this.session.modelRuntime.getProvider(providerId)?.auth.oauth?.signedInLabel ??
					`Logged in to ${providerName}`)
				: `Saved API key for ${providerName}`;

		const session = this.session;
		// Matches LLAMA_PROVIDER_ID from extensions/llama/provider.ts; kept inline to avoid coupling interactive mode to the built-in extension.
		const isLlamaCpp = providerId === "llama.cpp";
		// The bundled catalog cannot tell us which model this account recommends.
		const provider = session.modelRuntime.getProvider(providerId);
		const accountDefault = !!provider?.getDefaultModelId;
		const defaultModelId = hasDefaultModelProvider(providerId) ? defaultModelPerProvider[providerId] : undefined;
		const deferSelection =
			isUnknownModel(previousModel) &&
			(isLlamaCpp ||
				(accountDefault && provider.refreshModels !== undefined) ||
				(defaultModelId !== undefined &&
					!session.modelRuntime
						.getAvailableSnapshot()
						.some((model) => model.provider === providerId && model.id === defaultModelId)));
		const finishAuthentication = async () => {
			let selectedModel: Model<any> | undefined;
			let selectionStatus: string | undefined;
			let selectionError: string | undefined;
			if (isUnknownModel(previousModel)) {
				const availableModels = this.session.modelRuntime.getAvailableSnapshot();
				const providerModels = availableModels.filter((model) => model.provider === providerId);
				if (isLlamaCpp) {
					const guidance = llamaCppPostLoginGuidance(actionLabel, providerModels.length);
					selectionStatus = guidance.status;
					selectionError = guidance.error;
				} else if (!defaultModelId && !accountDefault) {
					selectionError = `${actionLabel}, but no default model is configured for provider "${providerId}". Use /model to select a model.`;
				} else if (providerModels.length === 0) {
					selectionError = `${actionLabel}, but no models are available for that provider. Use /model to select a model.`;
				} else {
					if (accountDefault) {
						const previous = getBranchSelection(
							session.sessionManager.getBranch({ images: "defer" }),
							(provider, id) => session.modelRuntime.getModel(provider, id),
						);
						const find = (provider: string | undefined, id: string | undefined) =>
							provider === providerId ? providerModels.find((model) => model.id === id) : undefined;
						selectedModel =
							find(previous?.provider, previous?.modelId) ??
							find(session.settingsManager.getDefaultProvider(), session.settingsManager.getDefaultModel());
					}
					selectedModel ??= findProviderDefault(session.modelRuntime, providerId, providerModels);
					if (!selectedModel && (accountDefault || providerId === "radius")) selectedModel = providerModels[0];
					if (!selectedModel) {
						selectionError = `${actionLabel}, but its default model "${defaultModelId}" is not available. Use /model to select a model.`;
					} else {
						try {
							// An account recommendation isn't a user preference.
							await this.session.setModel(selectedModel, { persist: !accountDefault });
						} catch (error: unknown) {
							selectedModel = undefined;
							const errorMessage = error instanceof Error ? error.message : String(error);
							selectionError = `${actionLabel}, but selecting its default model failed: ${errorMessage}. Use /model to select a model.`;
						}
					}
				}
			}

			await this.updateAvailableProviderCount();
			this.footer.invalidate();
			this.updateEditorBorderColor();
			if (selectedModel) {
				this.showStatus(`${actionLabel}. Selected ${selectedModel.id}. Credentials saved to ${getAuthPath()}`);
				void this.maybeWarnAboutAnthropicSubscriptionAuth(selectedModel);
			} else if (selectionStatus) {
				this.showStatus(`${selectionStatus} Credentials saved to ${getAuthPath()}`);
				void this.maybeWarnAboutAnthropicSubscriptionAuth();
			} else {
				this.showStatus(`${actionLabel}. Credentials saved to ${getAuthPath()}`);
				if (selectionError) {
					this.showError(selectionError);
				} else {
					void this.maybeWarnAboutAnthropicSubscriptionAuth();
				}
			}
		};
		if (deferSelection) {
			this.showStatus(`${actionLabel}. Credentials saved to ${getAuthPath()}. Refreshing model catalog…`);
		} else {
			await finishAuthentication();
		}

		const controller = new AbortController();
		const timeout = setTimeout(() => controller.abort(), 15_000);
		void session.workingSessionGate.run(async () =>
			session.modelRuntime
				.refresh({ providers: [providerId], signal: controller.signal })
				.then(async (result) => {
					// A session replacement retires the runtime and aborts its refresh; that is not a timeout.
					if (this.session !== session) return;
					if (result.aborted) {
						this.showWarning(`${actionLabel}, but its model catalog refresh timed out; using cached models.`);
					} else if (result.errors.size > 0) {
						this.showWarning(
							`${actionLabel}, but its model catalog could not be refreshed; using cached models.`,
						);
					}
					// Do not replace a model selected while the refresh was running.
					if (deferSelection && session.model === previousModel) {
						await finishAuthentication();
					}
					this.updateAvailableProviderCount();
					this.footer.invalidate();
					this.ui.requestRender();
				})
				.catch((error: unknown) => {
					if (this.session !== session) return;
					this.showWarning(
						`${actionLabel}, but its model catalog could not be refreshed: ${error instanceof Error ? error.message : String(error)}`,
					);
				})
				.finally(() => clearTimeout(timeout)),
		);
	}

	private showAmbientAuthDialog(providerOption: AuthSelectorProvider, onBack?: () => void): void {
		const restoreEditor = () => {
			this.editorContainer.clear();
			this.editorContainer.addChild(this.editor);
			this.ui.setFocus(this.editor);
			this.ui.requestRender();
		};

		const dialog = new LoginDialogComponent(
			this.ui,
			providerOption.id,
			() => {
				restoreEditor();
				onBack?.();
			},
			providerOption.name,
			`${providerOption.name} setup`,
		);
		dialog.showInfo(
			`${providerOption.method?.name ?? "Authentication"} is configured outside ${APP_NAME}.`,
			[],
			true,
		);

		this.editorContainer.clear();
		this.editorContainer.addChild(dialog);
		this.ui.setFocus(dialog);
		this.ui.requestRender();
	}

	private async showApiKeyLoginDialog(providerId: string, providerName: string, onBack?: () => void): Promise<void> {
		const previousModel = this.session.model;

		const dialog = new LoginDialogComponent(
			this.ui,
			providerId,
			(_success, _message) => {
				// Completion handled below
			},
			providerName,
		);

		if (providerId === "amazon-bedrock") {
			dialog.showDetails([
				theme.fg("text", "You can also use an AWS profile, IAM keys, or role-based credentials."),
				theme.fg("muted", "See:"),
				theme.fg("accent", `  ${path.join(getDocsPath(), "providers.md")}`),
			]);
		}

		this.editorContainer.clear();
		this.editorContainer.addChild(dialog);
		this.ui.setFocus(dialog);
		this.ui.requestRender();

		const restoreEditor = () => {
			this.editorContainer.clear();
			this.editorContainer.addChild(this.editor);
			this.ui.setFocus(this.editor);
			this.ui.requestRender();
		};

		try {
			await this.loginProvider(dialog, providerId, providerName, "api_key");
			restoreEditor();
			await this.completeProviderAuthentication(providerId, providerName, "api_key", previousModel);
		} catch (error: unknown) {
			restoreEditor();
			const errorMsg = error instanceof Error ? error.message : String(error);
			if (error instanceof CredentialSynchronizationError) {
				this.showError(
					`Saved API key for ${providerName}, but local model state could not be synchronized: ${errorMsg}`,
				);
			} else if (errorMsg === "Login cancelled") {
				onBack?.();
			} else {
				this.showError(`Failed to save API key for ${providerName}: ${errorMsg}`);
			}
		}
	}

	private showAuthSelect(
		dialog: LoginDialogComponent,
		prompt: Extract<AuthPrompt, { type: "select" }>,
		providerId: string,
	): Promise<string> {
		return new Promise((resolve, reject) => {
			const restoreDialog = () => {
				this.editorContainer.clear();
				this.editorContainer.addChild(dialog);
				this.ui.setFocus(dialog);
				this.ui.requestRender();
			};
			const labels = prompt.options.map((option) => option.label);
			const selector = new ExtensionSelectorComponent(
				prompt.message,
				labels,
				(_label, index) => {
					restoreDialog();
					const id = prompt.options[index]?.id;
					if (id !== undefined) resolve(id);
					else reject(new Error("Login cancelled"));
				},
				() => {
					restoreDialog();
					reject(new Error("Login cancelled"));
				},
				{ description: providerId === RADIUS_PROVIDER_ID ? RADIUS_LOGIN_INTRO : undefined },
			);
			this.editorContainer.clear();
			this.editorContainer.addChild(selector);
			this.ui.setFocus(selector);
			this.ui.requestRender();
		});
	}

	private async showAuthPrompt(dialog: LoginDialogComponent, prompt: AuthPrompt, providerId: string): Promise<string> {
		let response: Promise<string>;
		if (prompt.type === "select") {
			response = this.showAuthSelect(dialog, prompt, providerId);
		} else if (prompt.type === "manual_code") {
			response = dialog.showManualInput(prompt.message);
		} else {
			response = dialog.showPrompt(prompt.message, prompt.placeholder);
		}
		if (!prompt.signal) return response;
		if (prompt.signal.aborted) throw new Error("Login cancelled");
		const signal = prompt.signal;
		let onAbort: (() => void) | undefined;
		const aborted = new Promise<string>((_resolve, reject) => {
			onAbort = () => reject(new Error("Login cancelled"));
			signal.addEventListener("abort", onAbort, { once: true });
		});
		try {
			return await Promise.race([response, aborted]);
		} finally {
			if (onAbort) signal.removeEventListener("abort", onAbort);
		}
	}

	private notifyAuthDialog(dialog: LoginDialogComponent, event: AuthEvent): void {
		if (event.type === "auth_url") {
			dialog.showAuth(event.url, event.instructions);
		} else if (event.type === "device_code") {
			dialog.showDeviceCode(event);
			dialog.showWaiting("Waiting for authentication...");
		} else if (event.type === "info") {
			dialog.showInfo(event.message, event.links);
		} else {
			dialog.showProgress(event.message);
		}
	}

	private async loginProvider(
		dialog: LoginDialogComponent,
		providerId: string,
		providerName: string,
		method: "api_key" | "oauth",
	): Promise<void> {
		this.programStatus.setBlocked("login", { kind: "auth", message: `Log in to ${providerName}` });
		try {
			await this.session.modelRuntime.login(
				providerId,
				method,
				{
					signal: dialog.signal,
					prompt: (prompt) => this.showAuthPrompt(dialog, prompt, providerId),
					notify: (event) => this.notifyAuthDialog(dialog, event),
				},
				{
					getDeviceId: () => this.settingsManager.getOrCreateDeviceId(),
					getDeviceIdAsync: (signal) => this.settingsManager.getOrCreateDeviceIdAsync(signal),
				},
			);
		} finally {
			this.programStatus.setBlocked("login", undefined);
		}
	}

	private async showLoginDialog(providerId: string, providerName: string, onBack?: () => void): Promise<void> {
		const previousModel = this.session.model;
		// A provider's own sign-in wording (e.g. "Sign in with ChatGPT") replaces the generic "Login to <provider>".
		const loginLabel = this.session.modelRuntime.getProvider(providerId)?.auth.oauth?.loginLabel;
		const dialog = new LoginDialogComponent(
			this.ui,
			providerId,
			(_success, _message) => {},
			providerName,
			loginLabel,
		);
		this.editorContainer.clear();
		this.editorContainer.addChild(dialog);
		this.ui.setFocus(dialog);
		this.ui.requestRender();

		const restoreEditor = () => {
			this.editorContainer.clear();
			this.editorContainer.addChild(this.editor);
			this.ui.setFocus(this.editor);
			this.ui.requestRender();
		};

		try {
			await this.loginProvider(dialog, providerId, providerName, "oauth");
			restoreEditor();
			await this.completeProviderAuthentication(providerId, providerName, "oauth", previousModel);
			if (providerId === RADIUS_PROVIDER_ID) this.offerRadiusMcpServer(providerId, providerName);
		} catch (error: unknown) {
			restoreEditor();
			const errorMsg = error instanceof Error ? error.message : String(error);
			if (error instanceof CredentialSynchronizationError) {
				this.showError(
					`Logged in to ${providerName}, but local model state could not be synchronized: ${errorMsg}`,
				);
			} else if (dialog.signal.aborted || errorMsg === "Login cancelled") {
				onBack?.();
			} else {
				this.showError(`Failed to login to ${providerName}: ${errorMsg}`);
			}
		}
	}

	/**
	 * Offer to point the Radius MCP server in the global mcp.json at the Radius login, adding the server
	 * when missing. Nothing is asked when a global server already uses this login.
	 */
	private offerRadiusMcpServer(providerId: string, providerName: string): void {
		const plan = planRadiusMcpServer(providerId, getAgentDir(), this.sessionManager.getCwd());
		if (!plan) return;
		const { mcpPath, name, config } = plan;

		this.showSelector((done) => {
			const selector = new ExtensionSelectorComponent(
				`Configure the ${providerName} MCP for the best experience within Pi and to add web search?`,
				["Yes", "No"],
				async (option) => {
					done();
					if (option !== "Yes") return;
					let replaced: boolean;
					try {
						replaced = addMcpServerConfig(mcpPath, name, config);
					} catch (error: unknown) {
						this.showError(
							`Could not update ${mcpPath}: ${error instanceof Error ? error.message : String(error)}`,
						);
						return;
					}
					// The MCP extension reads mcp.json when the session starts.
					await this.handleReloadCommand();
					// After the reload, which rebuilds the chat and would drop an earlier status.
					this.showStatus(
						`${replaced ? "Updated" : "Added"} MCP server "${name}" in ${mcpPath} using the ${providerName} login.`,
					);
				},
				() => {
					done();
					this.ui.requestRender();
				},
			);
			return { component: selector, focus: selector };
		});
	}

	// =========================================================================
	// Command handlers
	// =========================================================================

	private handleReloadCommand(): Promise<void> {
		return this.session.workingSessionGate.runTransition(
			(owner) => this.reloadResources(owner),
			() => {},
		);
	}

	private async reloadResources(owner: symbol): Promise<void> {
		if (this.session.isStreaming) {
			this.showWarning("Wait for the current response to finish before reloading.");
			return;
		}
		if (this.session.isCompacting) {
			this.showWarning("Wait for compaction to finish before reloading.");
			return;
		}

		const reloadBox = new Container();
		const borderColor = (s: string) => theme.fg("border", s);
		reloadBox.addChild(new DynamicBorder(borderColor));
		reloadBox.addChild(new Spacer(1));
		reloadBox.addChild(
			new ThemedText(
				() => theme.fg("muted", "Reloading keybindings, extensions, skills, prompts, themes, and context files..."),
				1,
				0,
			),
		);
		reloadBox.addChild(new Spacer(1));
		reloadBox.addChild(new DynamicBorder(borderColor));

		const dismissReloadBox = (editor: Component) => {
			// A new session_start handler may already have put a prompt in the editor slot.
			if (this.editorContainer.children[0] !== reloadBox) return;
			this.editorContainer.clear();
			this.editorContainer.addChild(editor);
			this.ui.setFocus(editor);
			this.ui.requestRender();
		};

		let chatRestoredBeforeSessionStart = false;
		let previousEditor = this.editorContainer.children[0] ?? this.editor;
		const showReloadBox = () => {
			if (this.runtimeExiting) return;
			this.editorContainer.clear();
			this.editorContainer.addChild(reloadBox);
			this.ui.setFocus(reloadBox);
			this.ui.requestRender(true);
		};
		const restoreChatBeforeSessionStart = () => {
			if (chatRestoredBeforeSessionStart) {
				return;
			}
			this.hideThinkingBlock = this.settingsManager.getHideThinkingBlock();
			this.outputPad = this.settingsManager.getOutputPad();
			this.rebuildChatFromMessages();
			chatRestoredBeforeSessionStart = true;
		};

		const settingsWriteWarnings = new Set<string>();
		try {
			showReloadBox();
			await this.session.reload(
				{
					onSettingsWriteError: (error) => settingsWriteWarnings.add(formatSettingsWriteError(error)),
					beforeRetire: () => {
						this.resetExtensionUI();
						previousEditor = this.editor;
						// Cancelling dialogs restores the editor slot synchronously.
						queueMicrotask(showReloadBox);
					},
					beforeSessionStart: restoreChatBeforeSessionStart,
				},
				owner,
			);
			if (this.runtimeExiting) return;
			restoreChatBeforeSessionStart();
			this.keybindings.reload();
			const activeHeader = this.customHeader ?? this.builtInHeader;
			if (isExpandable(activeHeader)) {
				activeHeader.setExpanded(this.toolOutputExpanded);
			}
			setRegisteredThemes(this.session.resourceLoader.getThemes().themes);
			this.applyRuntimeSettings();
			this.themeController.applyFromSettings();
			this.setupAutocompleteProvider();
			const runner = this.session.extensionRunner;
			this.setupExtensionShortcuts(runner);
			this.showLoadedResources({
				force: false,
				showDiagnosticsWhenQuiet: true,
			});
			const savedImplicitProjectTrust = this.maybeSaveImplicitProjectTrustAfterReload();
			const modelsJsonError = this.session.modelRuntime.getError();
			if (modelsJsonError) {
				this.showWarning(`models.json error: ${modelsJsonError}`);
			}
			const keybindingsError = this.keybindings.getLoadError();
			if (keybindingsError) {
				this.showWarning(keybindingsError);
			}
			this.showStatus(
				savedImplicitProjectTrust
					? "Reloaded keybindings, extensions, skills, prompts, themes, and context files; saved project trust"
					: "Reloaded keybindings, extensions, skills, prompts, themes, and context files",
			);
			dismissReloadBox(this.editor as Component);
		} catch (error) {
			if (this.runtimeExiting) return;
			dismissReloadBox(previousEditor);
			this.showError(`Reload failed: ${error instanceof Error ? error.message : String(error)}`);
		} finally {
			if (!this.runtimeExiting) {
				// Reload may rebuild the transcript, so render the warnings once it finishes.
				for (const warning of settingsWriteWarnings) this.showWarning(warning);
			}
		}
	}

	private async handleExportCommand(text: string): Promise<void> {
		try {
			const { outputPath, maxSizeBytes } = parseExportCommandArgs(text);
			const filePath = await this.session.exportToFile(outputPath, {
				themeName: theme.name,
				maxSizeBytes,
			});
			this.showStatus(`Session exported to: ${filePath}`);
		} catch (error: unknown) {
			this.showError(`Failed to export session: ${error instanceof Error ? error.message : "Unknown error"}`);
		}
	}

	private getPathCommandArgument(text: string, command: "/export" | "/import"): string | undefined {
		if (text === command) {
			return undefined;
		}
		if (!text.startsWith(`${command} `)) {
			return undefined;
		}

		const argsString = text.slice(command.length + 1).trimStart();
		if (!argsString) {
			return undefined;
		}

		const firstChar = argsString[0];
		if (firstChar === '"' || firstChar === "'") {
			const closingQuoteIndex = argsString.indexOf(firstChar, 1);
			if (closingQuoteIndex < 0) {
				return undefined;
			}
			return argsString.slice(1, closingQuoteIndex);
		}

		const firstWhitespaceIndex = argsString.search(/\s/);
		if (firstWhitespaceIndex < 0) {
			return argsString;
		}
		return argsString.slice(0, firstWhitespaceIndex);
	}

	private async handleImportCommand(text: string): Promise<void> {
		const inputPath = this.getPathCommandArgument(text, "/import");
		if (!inputPath) {
			this.showError("Usage: /import <path.jsonl|.json[.gz|.zst]>");
			return;
		}

		const signal = this.dialogSignal;
		const confirmed = await this.showExtensionConfirm("Import session", `Replace current session with ${inputPath}?`);
		if (signal?.aborted) return;
		if (!confirmed) {
			this.showStatus("Import cancelled");
			return;
		}

		try {
			const result = await this.runtimeHost.importFromJsonl(inputPath);
			if (result.cancelled) {
				this.showStatus("Import cancelled");
				return;
			}
			this.showStatus(`Session imported from: ${inputPath}`);
		} catch (error: unknown) {
			if (error instanceof MissingSessionCwdError) {
				const choice = await this.promptForMissingSessionCwd(error);
				if (signal?.aborted) return;
				switch (choice) {
					case "continue": {
						const result = await cancelOnSettingsWriteError(
							this.runtimeHost,
							() => this.runtimeHost.importFromJsonl(inputPath, error.issue.fallbackCwd),
							(error) => this.handleRuntimeReplacementError("Failed to import session", error),
						);
						this.showStatus(result.cancelled ? "Import cancelled" : `Session imported from: ${inputPath}`);
						return;
					}
					case "fork": {
						let resolvedInputPath: string;
						try {
							resolvedInputPath = resolveSessionInputPath(
								inputPath,
								this.sessionManager,
								this.runtimeHost.cwd,
								this.runtimeHost.services.resourceLoader.getEventBus?.(),
							);
						} catch (forkError: unknown) {
							if (forkError instanceof SessionExecutionCwdError) {
								this.showError(`Failed to import session: ${forkError.message}`);
								return;
							}
							throw forkError;
						}
						const result = await this.switchToForkedSession(resolvedInputPath, error.issue.fallbackCwd);
						if (result.cancelled) this.showStatus("Import cancelled");
						return;
					}
					case undefined:
						this.showStatus("Import cancelled");
						return;
				}
			}
			if (
				error instanceof SessionImportFileNotFoundError ||
				error instanceof SessionExecutionCwdError ||
				error instanceof InvalidResumeBranchError
			) {
				this.showError(`Failed to import session: ${error.message}`);
				return;
			}
			await this.handleRuntimeReplacementError("Failed to import session", error);
		}
	}

	private async handleShareCommand(): Promise<void> {
		await shareSession({
			session: this.session,
			ui: this.ui,
			editorContainer: this.editorContainer,
			editor: this.editor,
			showStatus: (message) => this.showStatus(message),
			showError: (message) => this.showError(message),
		});
	}

	private async handleBugCommand(hint: string | undefined): Promise<void> {
		await reportBug(
			{
				session: this.session,
				ui: this.ui,
				editorContainer: this.editorContainer,
				editor: this.editor,
				keybindings: this.keybindings,
				showStatus: (message) => this.showStatus(message),
				showError: (message) => this.showError(message),
			},
			hint,
		);
	}

	private async handleCopyCommand(
		options: { flashConfirmation?: boolean; preferSelection?: boolean } = {},
	): Promise<void> {
		if (
			options.preferSelection &&
			this.ui instanceof TuiAltScreen &&
			!this.ui.getCopyOnSelect() &&
			this.ui.hasActiveSelection()
		) {
			await this.ui.copyActiveSelectionToClipboard();
			return;
		}

		const text = this.session.getLastAssistantText();
		if (!text) {
			this.showError("No agent messages to copy yet.");
			return;
		}

		try {
			await copyToClipboard(text);
			if (options.flashConfirmation && this.ui instanceof TuiAltScreen) {
				this.ui.flash("Copied!");
			} else {
				this.showStatus("Copied last agent message to clipboard");
			}
		} catch (error) {
			this.showError(error instanceof Error ? error.message : String(error));
		}
	}

	private handleNameCommand(text: string): void {
		const name = text.replace(/^\/name\s*/, "").trim();
		if (!name) {
			const currentName = this.sessionManager.getSessionName();
			if (currentName) {
				this.chatContainer.addChild(new Spacer(1));
				this.chatContainer.addChild(new ThemedText(() => theme.fg("dim", `Session name: ${currentName}`), 1, 0));
			} else {
				this.showWarning("Usage: /name <name>");
			}
			this.ui.requestRender();
			return;
		}

		this.session.setSessionName(name);
		const sessionName = this.sessionManager.getSessionName();
		if (sessionName !== name) {
			this.showWarning(`Session name was normalized from ${JSON.stringify(name)} to ${JSON.stringify(sessionName)}`);
		}
		this.chatContainer.addChild(new Spacer(1));
		const displayName = sessionName ?? name;
		this.chatContainer.addChild(new ThemedText(() => theme.fg("dim", `Session name set: ${displayName}`), 1, 0));
		this.ui.requestRender();
	}

	private async handleSessionCommand(): Promise<void> {
		const session = this.session;
		const { sessionId, sessionFile } = session;
		const runner = session.extensionRunner;
		const collected = await runner.emitSessionUsage();
		if (
			session !== this.session ||
			session.sessionId !== sessionId ||
			session.sessionFile !== sessionFile ||
			this.runtimeExiting ||
			runner.isRetiring ||
			session.extensionRunner !== runner
		)
			return;

		// Snapshot the stats; the text is built on demand so it follows theme changes.
		const stats = session.getSessionStats();
		const sessionName = this.sessionManager.getSessionName();
		const entries = this.sessionManager.getEntries({ images: "defer" });
		const report = sessionUsageReport(entries, collected);
		const cacheWaste = computeCacheWaste(entries, session.modelRuntime);
		const cacheWarmingStatus = session.cacheWarmingStatus;
		const cacheWarmingMode = this.settingsManager.getCacheWarmingMode();
		const model = session.model;
		const selectedModelKey = `${model?.provider}/${model?.id}`;
		const external = report.sources.length > 0 || report.incomplete;
		const usageBreakdown = usageCostBreakdown(report.local.rows);
		const sources = report.sources.map((source) => ({
			label: source.label,
			heading: usageSourceLabel(source),
			usage: sumUsageRows(source.rows),
			rows: usageCostBreakdown(source.rows),
		}));
		const renderInfo = (): string => {
			let info = `${theme.bold("Session Info")}\n\n`;
			if (sessionName) {
				info += `${theme.fg("dim", "Name:")} ${sessionName}\n`;
			}
			info += `${theme.fg("dim", "File:")} ${stats.sessionFile ?? "In-memory"}\n`;
			info += `${theme.fg("dim", "ID:")} ${stats.sessionId}\n\n`;
			info += `${theme.bold("Messages")}\n`;
			info += `${theme.fg("dim", "Total:")} ${stats.totalMessages}\n`;
			info += `${theme.fg("dim", "User:")} ${stats.userMessages}\n`;
			info += `${theme.fg("dim", "Assistant:")} ${stats.assistantMessages}\n`;
			info += `${theme.fg("dim", "Tools:")} ${stats.toolCalls} calls, ${stats.toolResults} results\n\n`;
			info += `${theme.bold(external ? "Tokens (main session)" : "Tokens")}\n`;
			// "Input" is the full prompt volume. With cache activity, split it into
			// cached (served from cache) vs uncached (everything else) - the only
			// provider-independent split. Cache writes, where reported, are a detail
			// of the uncached portion.
			const { input, cacheRead, cacheWrite } = stats.tokens;
			const promptTokens = input + cacheRead + cacheWrite;
			info += `${theme.fg("dim", "Input:")} ${promptTokens.toLocaleString()}\n`;
			if (promptTokens > 0 && (cacheRead > 0 || cacheWrite > 0)) {
				const hitRate = theme.fg("dim", `(${((cacheRead / promptTokens) * 100).toFixed(1)}%)`);
				info += `  ${theme.fg("dim", "Cached:")} ${cacheRead.toLocaleString()} ${hitRate}\n`;
				const written =
					cacheWrite > 0 ? ` ${theme.fg("dim", `(${cacheWrite.toLocaleString()} written to cache)`)}` : "";
				info += `  ${theme.fg("dim", "Uncached:")} ${(input + cacheWrite).toLocaleString()}${written}\n`;
			}
			info += `${theme.fg("dim", "Output:")} ${stats.tokens.output.toLocaleString()}\n`;
			info += `${theme.fg("dim", "Total:")} ${stats.tokens.total.toLocaleString()}\n`;

			info += `\n${theme.bold("Cache Warming")}\n`;
			info += `${theme.fg("dim", "Mode:")} ${cacheWarmingMode}\n`;
			info += `${theme.fg("dim", "Status:")} ${cacheWarmingStatus ? formatCacheWarmingStatus(cacheWarmingStatus) : "Inactive (cache warming unavailable)"}\n`;
			const decision = cacheWarmingStatus?.decision;
			if (decision?.economicsAvailable) {
				info += `${theme.fg("dim", "Cache miss penalty (catalog estimate):")} $${decision.missCost.toFixed(3)}\n`;
				info += `${theme.fg("dim", "Refresh cost (catalog estimate):")} $${decision.warmCost.toFixed(3)}\n`;
			}

			if (external || stats.cost > 0 || cacheWaste.missedTokens > 0) {
				info += `\n${theme.bold("Cost")}\n`;
				if (external) {
					const main = report.local.usage;
					info += `${theme.fg("dim", "Total:")} $${report.total.cost.total.toFixed(3)}`;
					if (report.incomplete) info += theme.fg("warning", " (incomplete)");
					if (sources.length > 0) {
						const split = [
							`Main: $${main.cost.total.toFixed(3)}`,
							...sources.map(({ label, usage }) => `${label}: $${usage.cost.total.toFixed(3)}`),
						];
						info += theme.fg("dim", ` (${split.join(" · ")})`);
					}
					info += formatUsageSubtotal("Main session", main) + formatUsageRows(usageBreakdown);
					for (const source of sources)
						info += formatUsageSubtotal(source.heading, source.usage) + formatUsageRows(source.rows);
					for (const error of report.errors) info += `\n${theme.fg("warning", `Missing usage: ${error}`)}`;
				} else {
					info += `${theme.fg("dim", "Total:")} $${stats.cost.toFixed(3)}`;
					// A single entry repeats the total, unless it names a model other than the selected one.
					if (usageBreakdown.length > 1 || usageBreakdown[0]?.key !== selectedModelKey)
						info += formatUsageRows(usageBreakdown);
				}
				if (cacheWaste.missedTokens > 0) {
					const requestLabel = cacheWaste.missCount === 1 ? "1 request" : `${cacheWaste.missCount} requests`;
					const scope = external ? "main session, all branches" : "all branches";
					info += `\n${theme.fg("dim", `Cache overlap estimate (${scope}):`)} ${cacheWaste.missedTokens.toLocaleString()} tokens, ${requestLabel}`;
					if (cacheWaste.modelSwitchCount > 0) {
						info += `\n  ${theme.fg("dim", `Includes ${cacheWaste.modelSwitchCount} expected model/provider ${cacheWaste.modelSwitchCount === 1 ? "transition" : "transitions"}`)}`;
					}
					if (cacheWaste.thinkingSwitchCount > 0) {
						info += `\n  ${theme.fg("dim", `Includes ${cacheWaste.thinkingSwitchCount} thinking-level ${cacheWaste.thinkingSwitchCount === 1 ? "transition" : "transitions"}`)}`;
					}
					if (cacheWaste.credentialSwitchCount > 0) {
						info += `\n  ${theme.fg("dim", `Includes ${cacheWaste.credentialSwitchCount} account ${cacheWaste.credentialSwitchCount === 1 ? "transition" : "transitions"}`)}`;
					}
					const cost =
						cacheWaste.unpricedMissCount === cacheWaste.missCount
							? "unknown"
							: `~$${cacheWaste.missedCost.toFixed(3)}${cacheWaste.unpricedMissCount > 0 ? " (priced subtotal)" : ""}`;
					info += `\n${theme.fg("dim", "Estimated extra cache cost:")} ${cost}`;
					if (cacheWaste.ancestorPriceCount > 0) {
						info += `\n  ${theme.fg("dim", `Prior observed read prices used for ${cacheWaste.ancestorPriceCount} ${cacheWaste.ancestorPriceCount === 1 ? "request" : "requests"} (approximate)`)}`;
					}
					if (cacheWaste.catalogPriceCount > 0) {
						info += `\n  ${theme.fg("dim", `Current catalog read prices used for ${cacheWaste.catalogPriceCount} ${cacheWaste.catalogPriceCount === 1 ? "request" : "requests"}`)}`;
					}
					if (cacheWaste.unpricedMissCount > 0) {
						info += `\n  ${theme.fg("dim", `Read price unknown for ${cacheWaste.unpricedMissCount} ${cacheWaste.unpricedMissCount === 1 ? "request" : "requests"}`)}`;
					}
					info += `\n${theme.fg("dim", "Token-count estimate vs. full cache hits; not measured waste or provider billing.")}`;
				}
			}
			return info;
		};

		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new ThemedText(renderInfo, 1, 0));
		this.ui.requestRender();
	}

	private handleChangelogCommand(): void {
		const changelogPath = getChangelogPath();
		// Oldest first, so the newest notes end up next to the editor. A fork build's own entries are newer
		// than every release.
		const sections = parseChangelog(changelogPath)
			.reverse()
			.map((e) => normalizeChangelogLinks(e.content, e));
		const forkCommit = getForkRelease()?.commit;
		const forkChangelog = forkCommit && getForkChangelog(changelogPath, forkCommit);
		if (forkChangelog) {
			sections.push(forkChangelog);
		}

		const changelogMarkdown = sections.length > 0 ? sections.join("\n\n") : "No changelog entries found.";

		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new DynamicBorder());
		this.chatContainer.addChild(new ThemedText(() => theme.bold(theme.fg("accent", "What's New")), 1, 0));
		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(this.createChangelogMarkdown(changelogMarkdown, 1, 1));
		this.chatContainer.addChild(new DynamicBorder());
		this.ui.requestRender();
	}

	/**
	 * Get capitalized display string for an app keybinding action.
	 */
	private getAppKeyDisplay(action: AppKeybinding): string {
		return keyDisplayText(action);
	}

	/**
	 * Get capitalized display string for an editor keybinding action.
	 */
	private getEditorKeyDisplay(action: Keybinding): string {
		return keyDisplayText(action);
	}

	private handleHotkeysCommand(): void {
		// Navigation keybindings
		const cursorUp = this.getEditorKeyDisplay("tui.editor.cursorUp");
		const cursorDown = this.getEditorKeyDisplay("tui.editor.cursorDown");
		const cursorLeft = this.getEditorKeyDisplay("tui.editor.cursorLeft");
		const cursorRight = this.getEditorKeyDisplay("tui.editor.cursorRight");
		const cursorWordLeft = this.getEditorKeyDisplay("tui.editor.cursorWordLeft");
		const cursorWordRight = this.getEditorKeyDisplay("tui.editor.cursorWordRight");
		const cursorLineStart = this.getEditorKeyDisplay("tui.editor.cursorLineStart");
		const cursorLineEnd = this.getEditorKeyDisplay("tui.editor.cursorLineEnd");
		const jumpForward = this.getEditorKeyDisplay("tui.editor.jumpForward");
		const jumpBackward = this.getEditorKeyDisplay("tui.editor.jumpBackward");
		const pageUp = this.getEditorKeyDisplay("tui.editor.pageUp");
		const pageDown = this.getEditorKeyDisplay("tui.editor.pageDown");

		// Editing keybindings
		const submit = this.getEditorKeyDisplay("tui.input.submit");
		const newLine = this.getEditorKeyDisplay("tui.input.newLine");
		const deleteWordBackward = this.getEditorKeyDisplay("tui.editor.deleteWordBackward");
		const deleteWordForward = this.getEditorKeyDisplay("tui.editor.deleteWordForward");
		const deleteToLineStart = this.getEditorKeyDisplay("tui.editor.deleteToLineStart");
		const deleteToLineEnd = this.getEditorKeyDisplay("tui.editor.deleteToLineEnd");
		const yank = this.getEditorKeyDisplay("tui.editor.yank");
		const yankPop = this.getEditorKeyDisplay("tui.editor.yankPop");
		const undo = this.getEditorKeyDisplay("tui.editor.undo");
		const tab = this.getEditorKeyDisplay("tui.input.tab");
		const cancelAutocomplete = this.getEditorKeyDisplay("tui.select.cancel");

		// App keybindings
		const interrupt = this.getAppKeyDisplay("app.interrupt");
		const clear = this.getAppKeyDisplay("app.clear");
		const exit = this.getAppKeyDisplay("app.exit");
		const suspend = this.getAppKeyDisplay("app.suspend");
		const cycleThinkingLevel = this.getAppKeyDisplay("app.thinking.cycle");
		const cycleModelForward = this.getAppKeyDisplay("app.model.cycleForward");
		const selectModel = this.getAppKeyDisplay("app.model.select");
		const expandTools = this.getAppKeyDisplay("app.tools.expand");
		const toggleThinking = this.getAppKeyDisplay("app.thinking.toggle");
		const externalEditor = this.getAppKeyDisplay("app.editor.external");
		const cycleModelBackward = this.getAppKeyDisplay("app.model.cycleBackward");
		const copyMessage = this.getAppKeyDisplay("app.message.copy");
		const reply = this.getAppKeyDisplay("app.message.reply");
		const followUp = this.getAppKeyDisplay("app.message.followUp");
		const dequeue = this.getAppKeyDisplay("app.message.dequeue");
		const pasteImage = this.getAppKeyDisplay("app.clipboard.pasteImage");

		let hotkeys = `
**Navigation**
| Key | Action |
|-----|--------|
| \`${cursorUp}\` / \`${cursorDown}\` / \`${cursorLeft}\` / \`${cursorRight}\` | Move cursor / browse history |
| \`${cursorWordLeft}\` / \`${cursorWordRight}\` | Move by word |
| \`${cursorLineStart}\` | Start of line |
| \`${cursorLineEnd}\` | End of line |
| \`${jumpForward}\` | Jump forward to character |
| \`${jumpBackward}\` | Jump backward to character |
| \`${pageUp}\` / \`${pageDown}\` | Scroll by page |

**Editing**
| Key | Action |
|-----|--------|
| \`${submit}\` | Send message |
| \`${newLine}\` | New line${process.platform === "win32" ? " (Ctrl+Enter on Windows Terminal)" : ""} |
| \`${deleteWordBackward}\` | Delete word backwards |
| \`${deleteWordForward}\` | Delete word forwards |
| \`${deleteToLineStart}\` | Delete to start of line |
| \`${deleteToLineEnd}\` | Delete to end of line |
| \`${yank}\` | Paste the most-recently-deleted text |
| \`${yankPop}\` | Cycle through the deleted text after pasting |
| \`${undo}\` | Undo |

**Other**
| Key | Action |
|-----|--------|
| \`${tab}\` | Path completion / accept autocomplete |
| \`${cancelAutocomplete}\` | Cancel autocomplete |
| \`${interrupt}\` | Abort streaming or running bash command |
| \`${clear}\` | Clear editor (first) / exit (second) |
| \`${exit}\` | Exit (when editor is empty) |
| \`${suspend}\` | Suspend to background |
| \`${cycleThinkingLevel}\` | Cycle thinking level |
| \`${cycleModelForward}\` / \`${cycleModelBackward}\` | Cycle models |
| \`${selectModel}\` | Open model selector |
| \`${expandTools}\` | Toggle tool output expansion |
| \`${toggleThinking}\` | Toggle thinking block visibility |
| \`${externalEditor}\` | Edit message in external editor |
| \`${copyMessage}\` | Copy selection or last assistant message |
| \`${reply}\` | Quote selected transcript text in the editor (fullscreen) |
| \`${followUp}\` | Queue follow-up message |
| \`${dequeue}\` | Restore queued prompts |
| \`${pasteImage}\` | Paste files on macOS, images, or text from clipboard |
| \`/\` | Slash commands |
| \`!\` | Run bash command |
| \`!!\` | Run bash command (excluded from context) |
`;

		// Add extension-registered shortcuts
		const extensionRunner = this.session.extensionRunner;
		const shortcuts = extensionRunner.getShortcuts(this.keybindings.getEffectiveConfig());
		if (shortcuts.size > 0) {
			hotkeys += `
**Extensions**
| Key | Action |
|-----|--------|
`;
			for (const [key, shortcut] of shortcuts) {
				const description = shortcut.description ?? shortcut.extensionPath;
				const keyDisplay = formatKeyText(key, { capitalize: true });
				hotkeys += `| \`${keyDisplay}\` | ${description} |\n`;
			}
		}

		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new DynamicBorder());
		this.chatContainer.addChild(new ThemedText(() => theme.bold(theme.fg("accent", "Keyboard Shortcuts")), 1, 0));
		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new Markdown(hotkeys.trim(), 1, 1, this.getMarkdownThemeWithSettings()));
		this.chatContainer.addChild(new DynamicBorder());
		this.ui.requestRender();
	}

	private async handleClearCommand(): Promise<void> {
		InteractiveMode.cancelEmptySessionResumeHint(this);
		try {
			const result = await this.runtimeHost.newSession();
			if (result.cancelled) {
				return;
			}
			this.chatContainer.addChild(new Spacer(1));
			this.chatContainer.addChild(new ThemedText(() => theme.fg("accent", "✓ New session started"), 1, 1));
			this.ui.requestRender();
		} catch (error: unknown) {
			await this.handleRuntimeReplacementError("Failed to create session", error);
		}
	}

	private handleDebugCommand(): void {
		const width = this.ui.terminal.columns;
		const height = this.ui.terminal.rows;
		const allLines = this.ui.render(width);

		const debugLogPath = getDebugLogPath();
		const debugData = [
			`Debug output at ${new Date().toISOString()}`,
			`Terminal: ${width}x${height}`,
			`Total lines: ${allLines.length}`,
			"",
			"=== All rendered lines with visible widths ===",
			...allLines.map((line, idx) => {
				const vw = visibleWidth(line);
				const escaped = JSON.stringify(line);
				return `[${idx}] (w=${vw}) ${escaped}`;
			}),
			"",
			"=== Agent messages (JSONL) ===",
			...this.session.messages.map((msg) => JSON.stringify(msg)),
			"",
		].join("\n");

		fs.mkdirSync(path.dirname(debugLogPath), { recursive: true });
		fs.writeFileSync(debugLogPath, debugData);

		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(
			new ThemedText(() => `${theme.fg("accent", "✓ Debug log written")}\n${theme.fg("muted", debugLogPath)}`, 1, 1),
		);
		this.ui.requestRender();
	}

	private handleArminSaysHi(): void {
		if (playArmin3d(this.renderer)) return;
		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new ArminComponent(this.ui));
		this.ui.requestRender();
	}

	/** Plays the Pi to Radius easter egg. It offers the Radius login only when Radius is not signed in yet. */
	private playRadius(): boolean {
		if (this.session.modelRuntime.getProviderAuthStatus(RADIUS_PROVIDER_ID).configured) {
			return playRadius3d(this.renderer, undefined);
		}
		return playRadius3d(this.renderer, () => {
			this.handleLoginCommand(RADIUS_PROVIDER_ID).catch((error: unknown) => {
				this.showError(`Radius login failed: ${error instanceof Error ? error.message : String(error)}`);
			});
		});
	}

	private handleDementedDelves(): void {
		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new EarendilAnnouncementComponent());
		this.ui.requestRender();
	}

	private async handleBashCommand(command: string, excludeFromContext = false): Promise<void> {
		const extensionRunner = this.session.extensionRunner;

		// Emit user_bash event to let extensions intercept
		let eventResult: UserBashEventResult | undefined;
		try {
			eventResult = await extensionRunner.emitUserBash({
				type: "user_bash",
				command,
				excludeFromContext,
				cwd: this.sessionManager.getCwd(),
			});
		} catch {
			// The extension runner already reported the error. Do not fall back to local execution.
			return;
		}

		// If extension returned a full result, use it directly
		if (eventResult?.result) {
			const result = eventResult.result;

			// Create UI component for display
			this.bashComponent = new BashExecutionComponent(
				command,
				this.ui,
				excludeFromContext,
				this.outputPad,
				!!this.compactView,
			);
			this.bashComponent.setExpanded(this.toolOutputExpanded);
			if (this.session.isStreaming) {
				this.pendingMessagesContainer.addChild(this.bashComponent);
				this.pendingBashComponents.push(this.bashComponent);
			} else {
				this.chatContainer.addChild(this.bashComponent);
			}

			// Show output and complete
			if (result.output) {
				this.bashComponent.appendOutput(result.output);
			}
			this.bashComponent.setComplete(
				result.exitCode,
				result.cancelled,
				result.truncated ? ({ truncated: true, content: result.output } as TruncationResult) : undefined,
				result.fullOutputPath,
				result.fullOutputError,
			);

			// Record the result in session
			this.session.recordBashResult(command, result, { excludeFromContext });
			this.bashComponent = undefined;
			this.ui.requestRender();
			return;
		}

		// Normal execution path (possibly with custom operations)
		const isDeferred = this.session.isStreaming;
		this.bashComponent = new BashExecutionComponent(
			command,
			this.ui,
			excludeFromContext,
			this.outputPad,
			!!this.compactView,
		);
		this.bashComponent.setExpanded(this.toolOutputExpanded);

		if (isDeferred) {
			// Show in pending area when agent is streaming
			this.pendingMessagesContainer.addChild(this.bashComponent);
			this.pendingBashComponents.push(this.bashComponent);
		} else {
			// Show in chat immediately when agent is idle
			this.chatContainer.addChild(this.bashComponent);
		}
		this.ui.requestRender();

		try {
			const result = await this.session.executeBash(
				command,
				(chunk) => {
					if (this.bashComponent) {
						this.bashComponent.appendOutput(chunk);
						this.ui.requestRender();
					}
				},
				{ excludeFromContext, operations: eventResult?.operations },
			);

			if (this.bashComponent) {
				this.bashComponent.setComplete(
					result.exitCode,
					result.cancelled,
					result.truncated ? ({ truncated: true, content: result.output } as TruncationResult) : undefined,
					result.fullOutputPath,
					result.fullOutputError,
				);
			}
		} catch (error) {
			if (this.bashComponent) {
				this.bashComponent.setComplete(undefined, false);
			}
			this.showError(`Bash command failed: ${error instanceof Error ? error.message : "Unknown error"}`);
		}

		this.bashComponent = undefined;
		this.ui.requestRender();
	}

	private async handleCompactCommand(customInstructions?: string): Promise<void> {
		try {
			await this.session.compact(customInstructions);
		} catch {
			// Ignore, will be emitted as an event
		}
	}

	async stop(fullscreenExitOutput = this.settingsManager.getFullscreenExitOutput()): Promise<void> {
		InteractiveMode.cancelEmptySessionResumeHint(this);
		if (this.packageUpdateCheckImmediate !== undefined) {
			clearImmediate(this.packageUpdateCheckImmediate);
			this.packageUpdateCheckImmediate = undefined;
		}
		this.unsubscribeHighlightLanguages?.();
		this.unsubscribeHighlightLanguages = undefined;
		this.unsubscribeImageReady?.();
		this.unsubscribeImageReady = undefined;
		this.unsubscribeCapabilitiesChange?.();
		this.unsubscribeCapabilitiesChange = undefined;
		this.disposeActiveSelector();
		if (this.settingsManager.getShowTerminalProgress()) {
			this.ui.terminal.setProgress(false);
		}
		this.clearStatusIndicator();
		this.themeController.disableAutoSync();
		this.clearExtensionTerminalInputListeners();
		this.footer.dispose();
		this.footerDataProvider.dispose();
		if (this.unsubscribe) {
			this.unsubscribe();
		}
		if (this.isInitialized) {
			this.isInitialized = false;
			await this.stopInteractiveTui(fullscreenExitOutput);
		}
		disposeTranscript(this.chatContainer, this.pendingTools);
		this.unregisterSignalHandlers();
	}
}
