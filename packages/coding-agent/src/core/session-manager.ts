import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
	type Api,
	type AssistantMessage,
	getCurrentSystemMessage,
	getCurrentTools,
	getInitialSystemMessage,
	getNetToolChanges,
	type InputContent,
	isHostedPersistentReply,
	type JsonObject,
	type Message,
	type MessageOrigin,
	type Model,
	type ProviderSummaryScope,
	type SystemMessage,
	type TextContent,
	type Tool,
	type ToolReference,
	type ToolResultMessage,
	type Usage,
	type UserMessage,
	uuidv7,
} from "@earendil-works/pi-ai";
import { withoutContextUsageAnchor } from "@earendil-works/pi-ai/utils/estimate";
import { randomUUID } from "crypto";
import {
	accessSync,
	closeSync,
	constants,
	existsSync,
	fstatSync,
	fsyncSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	type Stats,
	statSync,
	unlinkSync,
	writeFileSync,
} from "fs";
import { type FileHandle, open, readdir, readFile, stat } from "fs/promises";
import { basename, dirname, join } from "path";
import { StringDecoder } from "string_decoder";
import { isDeepStrictEqual } from "util";
import { crc32 } from "zlib";
import { APP_NAME, getAgentDir as getDefaultAgentDir, getSessionsDir } from "../config.ts";
import { atomicWriteFileSync } from "../utils/atomic-file.ts";
import { normalizePath, pathsEqual, resolvePath } from "../utils/paths.ts";
import {
	canCopyJournalLine,
	hasDeferredJournalHistory,
	JournalEntryDecoder,
	JournalEntryEncoder,
	JournalHistory,
	normalizeJournalNumbersInPlace,
} from "./journal-entries.ts";
import {
	deferJournalBlobs,
	deferJournalImages,
	hasJournalMedia,
	hasUnresolvedJournalMedia,
	type Journal,
	materializeJournalEntries,
	materializeJournalEntry,
	parseDeferredJournalLine,
	prepareJournalEntry,
	resolveBlobDir,
	resolveJournalBlobStore,
	retainDeferredJournalImages,
	visitJournalLines,
} from "./journal-images.ts";
import {
	type BashExecutionMessage,
	type CustomMessage,
	convertToLlm,
	createBranchSummaryMessage,
	createCompactionSummaryMessage,
	createCustomMessage,
} from "./messages.ts";
import { isCompressedOrJsonSessionFile, parseExportedSessionFile } from "./session-archive.ts";
import { bindToolVisibility } from "./tool-visibility-usage.ts";
import type { JournalLineDigest, JournalLineDigests } from "./working-session-journal.ts";

export { parseSessionEntries } from "./journal-entries.ts";

export const CURRENT_SESSION_VERSION = 3;

export interface SessionHeader {
	type: "session";
	version?: number; // v1 sessions don't have this
	id: string;
	timestamp: string;
	cwd: string;
	parentSession?: string;
	/**
	 * Session id sent to providers when it differs from `id`. A session that starts with a copy of
	 * another session's conversation carries the id that conversation was sent under, so its
	 * requests reach the provider prompt cache that already holds the copied part.
	 */
	cacheSessionId?: string;
}

export interface NewSessionOptions {
	id?: string;
	parentSession?: string;
}

export interface SessionDirectoryOptions {
	agentDir?: string;
}

export interface SessionManagerOptions extends NewSessionOptions, SessionDirectoryOptions {}

export interface SessionEntryBase {
	type: string;
	id: string;
	parentId: string | null;
	timestamp: string;
}

export interface SessionMessageEntry extends SessionEntryBase {
	type: "message";
	message: AgentMessage;
	/** A change in request-time hidden declarations, inherited by later receipts on this branch. */
	hiddenToolDeclarations?: readonly string[];
}

export interface ThinkingLevelChangeEntry extends SessionEntryBase {
	type: "thinking_level_change";
	thinkingLevel: string;
}

export interface ModelChangeEntry extends SessionEntryBase {
	type: "model_change";
	provider: string;
	modelId: string;
}

export interface UsageEntry
	extends SessionEntryBase,
		Pick<AssistantMessage, "cacheIdentity" | "durationMs" | "thinkingLevel" | "providerThinkingLevel"> {
	type: "usage";
	/** Arbitrary usage category, such as "cache_warm". */
	kind: string;
	provider: string;
	model: string;
	usage: Usage;
	/** Optional human-readable qualifier for usage notices. */
	note?: string;
	/** This cache warming replay missed or read too little of the original cache to keep warming. */
	cacheWarmMissed?: boolean;
}

/**
 * Record of the provider-written summary block that an extension asked for with a compaction.
 * Pi writes it; extensions read it. Present on every compaction that asked, also when no block
 * was made.
 */
export interface CompactionProviderSummary {
	/** Provider, API and model the request was (or would have been) sent to. Only they are sent the block. */
	provider: string;
	api: string;
	model: string;
	/** The signed block exactly as the provider returned it. Absent when none was made. */
	block?: JsonObject;
	/** A window block also covers the retained tail. Older blocks cover only the prefix. */
	scope?: ProviderSummaryScope;
	/** Optional opaque account/credential identity set by a routing provider. */
	cacheIdentity?: string;
	/** Why there is no block. Absent when `block` is present. */
	reason?: string;
	/**
	 * Tools added in the removed prefix. Pi declares these after the leading system message.
	 * Changes within the retained tail stay in place, even when the block covers them.
	 */
	toolsAdded?: Tool[];
	/** Tools removed in the same prefix. */
	toolsRemoved?: ToolReference[];
	/** Seconds the request took. 0 when no request was sent. */
	seconds: number;
	/** Usage of the request. Also included in the entry's `usage`. Absent when no request was sent. */
	usage?: Usage;
}

export interface CompactionEntry<T = unknown> extends SessionEntryBase {
	type: "compaction";
	summary: string;
	firstKeptEntryId: string;
	tokensBefore: number;
	/** Extension-specific data (e.g., ArtifactIndex, version markers for structured compaction) */
	details?: T;
	/** Usage from the LLM call(s) that generated this summary, if available */
	usage?: Usage;
	/** True if generated by an extension, undefined/false if pi-generated (backward compatible) */
	fromHook?: boolean;
	/**
	 * Leading system message of the compacted context: the prompt at this compaction boundary and
	 * the tool list of the first system message of the context before the compaction. Entries
	 * written before `toolUpdate` existed hold the complete tool state at the boundary instead.
	 * With a provider summary block it is the leading system message of the context before the
	 * compaction, unchanged: the prompt is the one that message had, not the current one.
	 */
	systemMessage?: SystemMessage;
	/**
	 * Tool changes carried by this compaction entry. On standard compactions, it follows
	 * `systemMessage` in the compacted context and lists tools that differ from `systemMessage`
	 * (excluding any idle `tool_search`-loaded tools pruned at this boundary). On entries with a
	 * provider summary block, `providerSummary` records summarized tool changes and `toolUpdate`
	 * is present only when idle search-loaded tools were pruned, carrying only `toolsRemoved`
	 * and projected after `compactionSummary`. Absent when no net changes remain.
	 */
	toolUpdate?: SystemMessage;
	/** Provider-written summary block requested with this compaction, and the record of that request. */
	providerSummary?: CompactionProviderSummary;
}

export interface BranchSummaryEntry<T = unknown> extends SessionEntryBase {
	type: "branch_summary";
	fromId: string;
	summary: string;
	/** Extension-specific data (not sent to LLM) */
	details?: T;
	/** Usage from the LLM call that generated this summary, if available */
	usage?: Usage;
	/** True if generated by an extension, false if pi-generated */
	fromHook?: boolean;
}

/**
 * Custom entry for extensions to store extension-specific data in the session.
 * Use customType to identify your extension's entries.
 *
 * Purpose: Persist extension state across session reloads. On reload, extensions can
 * scan entries for their customType and reconstruct internal state.
 *
 * Does NOT participate in LLM context (ignored by buildSessionContext).
 * For injecting content into context, see CustomMessageEntry.
 */
export interface CustomEntry<T = unknown> extends SessionEntryBase {
	type: "custom";
	customType: string;
	data?: T;
}

/** Label entry for user-defined bookmarks/markers on entries. */
export interface LabelEntry extends SessionEntryBase {
	type: "label";
	targetId: string;
	label: string | undefined;
}

/** Session metadata entry (e.g., user-defined display name). */
export interface SessionInfoEntry extends SessionEntryBase {
	type: "session_info";
	name?: string;
}

/**
 * Custom message entry for extensions to inject messages into LLM context.
 * Use customType to identify your extension's entries.
 *
 * Unlike CustomEntry, this DOES participate in LLM context.
 * The content is converted to a user message in buildSessionContext().
 * Use details for extension-specific metadata (not sent to LLM).
 *
 * display controls TUI rendering:
 * - false: hidden entirely
 * - true: rendered with distinct styling (different from user messages)
 */
export interface CustomMessageEntry<T = unknown> extends SessionEntryBase {
	type: "custom_message";
	customType: string;
	origin?: MessageOrigin;
	content: string | InputContent[];
	details?: T;
	display: boolean;
}

/** Content that an append-only context edit may replace without changing message metadata. */
export type ContextEditableContent =
	| UserMessage["content"]
	| AssistantMessage["content"]
	| ToolResultMessage["content"]
	| CustomMessage["content"];

/** Append-only change to one earlier entry's contribution to model context. */
export interface ContextEditEntry extends SessionEntryBase {
	type: "context_edit";
	targetId: string;
	/** Null omits the target from model context. A value replaces only its content. */
	replacement: { content: ContextEditableContent } | null;
}

/** Session entry - has id/parentId for tree structure (returned by "read" methods in SessionManager) */
export type SessionEntry =
	| SessionMessageEntry
	| ThinkingLevelChangeEntry
	| ModelChangeEntry
	| UsageEntry
	| CompactionEntry
	| BranchSummaryEntry
	| CustomEntry
	| CustomMessageEntry
	| ContextEditEntry
	| LabelEntry
	| SessionInfoEntry;

/** Raw file entry (includes header) */
export type FileEntry = SessionHeader | SessionEntry;

/** Tree node for getTree() - defensive copy of session structure */
export interface SessionTreeNode {
	entry: SessionEntry;
	children: SessionTreeNode[];
	/** Resolved label for this entry, if any */
	label?: string;
	/** Timestamp of the latest label change for this entry, if any */
	labelTimestamp?: string;
}

export interface ProjectedSessionEntry {
	/** Raw append-only entry that owns this projected contribution. */
	sourceEntry: SessionEntry;
	/** Model-visible messages after context edits. Empty for state-only entries and omissions. */
	messages: AgentMessage[];
}

export interface SessionProjection {
	entries: ProjectedSessionEntry[];
	messages: AgentMessage[];
	thinkingLevel: string;
	model: { provider: string; modelId: string } | null;
}

export interface ReadonlyProjectedSessionEntry {
	readonly sourceEntry: SessionEntry;
	readonly messages: readonly AgentMessage[];
}

export interface ReadonlySessionProjection {
	readonly entries: readonly ReadonlyProjectedSessionEntry[];
	readonly messages: readonly AgentMessage[];
	readonly thinkingLevel: string;
	readonly model: Readonly<SessionProjection["model"]>;
}

export interface SessionContext {
	messages: AgentMessage[];
	thinkingLevel: string;
	model: { provider: string; modelId: string } | null;
}

export interface SessionInfo {
	path: string;
	id: string;
	/** Working directory where the session was started. Empty string for old sessions. */
	cwd: string;
	/** User-defined display name from session_info entries. */
	name?: string;
	/** Path to the parent session (if this session was forked). */
	parentSessionPath?: string;
	created: Date;
	modified: Date;
	messageCount: number;
	/** First user message text (truncated to a 512-code-point preview when `isSummary` is true), or "(no messages)". */
	firstMessage: string;
	/** Full concatenated user/assistant message text; empty string when `isSummary` is true. */
	allMessagesText: string;
	/** True when loaded from the summary index without full-text `allMessagesText` hydration. */
	isSummary?: boolean;
}

export type ReadonlySessionManager = Pick<
	SessionManager,
	| "getCwd"
	| "getSessionDir"
	| "getSessionId"
	| "getSessionFile"
	| "getLeafId"
	| "getLeafEntry"
	| "getEntry"
	| "getLabel"
	| "getBranch"
	| "buildContextEntries"
	| "buildSessionProjection"
	| "getHeader"
	| "getEntries"
	| "getTree"
	| "getSessionName"
>;

function createSessionId(): string {
	return uuidv7();
}

export function assertValidSessionId(id: string): void {
	if (!/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(id)) {
		throw new Error(
			"Session id must be non-empty, contain only alphanumeric characters, '-', '_', and '.', and start and end with an alphanumeric character",
		);
	}
}

/** Generate a unique short ID (8 hex chars, collision-checked) */
function generateId(byId: { has(id: string): boolean }): string {
	for (let i = 0; i < 100; i++) {
		const id = randomUUID().slice(0, 8);
		if (!byId.has(id)) return id;
	}
	// Fallback to full UUID if somehow we have collisions
	return randomUUID();
}

/** A batch has no live entry index until all its entries have been assigned IDs. */
function reserveId(ids: Set<string>): string {
	const id = generateId(ids);
	ids.add(id);
	return id;
}

/** Migrate v1 → v2: add id/parentId tree structure. Mutates in place. */
function migrateV1ToV2(entries: FileEntry[]): void {
	const ids = new Set<string>();
	let prevId: string | null = null;

	for (const entry of entries) {
		if (entry.type === "session") {
			entry.version = 2;
			continue;
		}

		entry.id = reserveId(ids);
		entry.parentId = prevId;
		prevId = entry.id;

		// Convert firstKeptEntryIndex to firstKeptEntryId for compaction
		if (entry.type === "compaction") {
			const comp = entry as CompactionEntry & { firstKeptEntryIndex?: number };
			if (typeof comp.firstKeptEntryIndex === "number") {
				const targetEntry = entries[comp.firstKeptEntryIndex];
				if (targetEntry && targetEntry.type !== "session") {
					comp.firstKeptEntryId = targetEntry.id;
				}
				delete comp.firstKeptEntryIndex;
			}
		}
	}
}

/** Migrate v2 → v3: rename hookMessage role to custom. Mutates in place. */
function migrateV2ToV3(entries: FileEntry[]): void {
	for (const entry of entries) {
		if (entry.type === "session") {
			entry.version = 3;
			continue;
		}

		// Update message entries with hookMessage role
		if (entry.type === "message") {
			const msgEntry = entry as SessionMessageEntry;
			if (isValidSessionMessage(msgEntry.message) && (msgEntry.message as { role: string }).role === "hookMessage") {
				(msgEntry.message as { role: string }).role = "custom";
			}
		}
	}
}

/**
 * Run all necessary migrations to bring entries to current version.
 * Mutates entries in place. Returns true if any migration was applied.
 */
function migrateToCurrentVersion(entries: FileEntry[]): boolean {
	const header = entries.find((e) => e.type === "session") as SessionHeader | undefined;
	const version = header?.version ?? 1;

	if (version >= CURRENT_SESSION_VERSION) return false;

	if (version < 2) migrateV1ToV2(entries);
	if (version < 3) migrateV2ToV3(entries);

	return true;
}

/** Exported for testing */
export function migrateSessionEntries(entries: FileEntry[]): void {
	migrateToCurrentVersion(entries);
}

export function getLatestCompactionEntry(entries: SessionEntry[]): CompactionEntry | null {
	for (let i = entries.length - 1; i >= 0; i--) {
		if (entries[i].type === "compaction") {
			return entries[i] as CompactionEntry;
		}
	}
	return null;
}

function buildEntryIndex(entries: FileEntry[], byId?: Map<string, SessionEntry>): Map<string, SessionEntry> {
	if (byId) return byId;
	const index = new Map<string, SessionEntry>();
	for (const entry of entries) {
		if (entry.type !== "session") index.set(entry.id, entry);
	}
	return index;
}

function buildSessionPath(
	entries: FileEntry[],
	leafId?: string | null,
	byId?: Map<string, SessionEntry>,
): SessionEntry[] {
	if (leafId === null) {
		return [];
	}
	const index = buildEntryIndex(entries, byId);
	let leaf: SessionEntry | undefined;
	if (leafId) {
		leaf = index.get(leafId);
	}
	leaf ??= entries.findLast((entry): entry is SessionEntry => entry.type !== "session");
	return pathFromLeaf(index, leaf);
}

export class SessionParentCycleError extends Error {
	constructor(entryId: string) {
		super(`Cycle in session parent links at entry ${entryId}`);
		this.name = "SessionParentCycleError";
	}
}

function pathFromLeaf(index: ReadonlyMap<string, SessionEntry>, leaf: SessionEntry | undefined): SessionEntry[] {
	const path: SessionEntry[] = [];
	let current: SessionEntry | undefined = leaf;
	while (current) {
		// A valid branch cannot visit more entries than the journal contains.
		if (path.length >= index.size) throw new SessionParentCycleError(current.id);
		path.push(current);
		current = current.parentId ? index.get(current.parentId) : undefined;
	}
	path.reverse();
	return path;
}

type SessionContextSettings = Pick<SessionContext, "thinkingLevel" | "model"> & {
	persistent: boolean;
	persistentRenewal?: { target: string; entryId: string };
	hiddenToolDeclarations?: readonly string[];
	hiddenToolDeclarationsAtCheckpoint?: readonly string[];
};

function renewalTarget(model: Model<Api>): string {
	return `${model.provider}\0${model.api}\0${model.id}`;
}

function compactionRetainsConversation(
	entries: readonly ReadonlyProjectedSessionEntry[],
	firstKeptEntryId: string | null,
): boolean {
	if (firstKeptEntryId === null) return false;
	const kept = entries.findLastIndex((item) => item.sourceEntry.id === firstKeptEntryId);
	return kept >= 0 && entries.slice(kept).some((item) => item.messages.some((message) => message.role !== "system"));
}

function isValidSessionMessage(message: unknown): message is AgentMessage {
	return (
		typeof message === "object" &&
		message !== null &&
		!Array.isArray(message) &&
		typeof (message as { role?: unknown }).role === "string"
	);
}

function isValidParsedEntry(entry: unknown): entry is FileEntry {
	if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
	const candidate = entry as { type?: unknown; message?: unknown };
	if (candidate.type === "message" && !isValidSessionMessage(candidate.message)) return false;
	return true;
}

function recordSkippedEntryParent(entry: unknown, skippedParents: Map<string, string | null>): void {
	if (!entry || typeof entry !== "object" || Array.isArray(entry)) return;
	const candidate = entry as { type?: unknown; id?: unknown; parentId?: unknown };
	if (candidate.type !== "message" || typeof candidate.id !== "string" || candidate.id === "") return;
	if (typeof candidate.parentId === "string" || candidate.parentId === null) {
		skippedParents.set(candidate.id, candidate.parentId);
	}
}

function resolveSurvivingParentId(
	parentId: string | null,
	skippedParents: ReadonlyMap<string, string | null>,
): string | null {
	let current = parentId;
	const visited = new Set<string>();
	while (typeof current === "string" && skippedParents.has(current)) {
		if (visited.has(current)) return null;
		visited.add(current);
		current = skippedParents.get(current) ?? null;
	}
	return current;
}

function reconnectSkippedParents(entries: FileEntry[], skippedParents: ReadonlyMap<string, string | null>): void {
	if (skippedParents.size === 0) return;
	for (const entry of entries) {
		if (entry.type !== "session" && typeof entry.parentId === "string" && skippedParents.has(entry.parentId)) {
			entry.parentId = resolveSurvivingParentId(entry.parentId, skippedParents);
		}
	}
}

function receiptVisibilityChange(entry: SessionEntry): readonly string[] | undefined {
	if (entry.type !== "message" || entry.hiddenToolDeclarations === undefined) return undefined;
	// Older or imported journals are untyped input.
	const names: unknown = entry.hiddenToolDeclarations;
	return Array.isArray(names) && names.every((name) => typeof name === "string") ? names : undefined;
}

function applySessionContextSettings(settings: SessionContextSettings, entry: SessionEntry): void {
	if (entry.type === "thinking_level_change") {
		settings.thinkingLevel = entry.thinkingLevel;
	} else if (entry.type === "custom" && entry.customType === "pi.persistent") {
		settings.persistent = entry.data === true;
		if (!settings.persistent) settings.persistentRenewal = undefined;
	} else if (entry.type === "custom" && entry.customType === "pi.persistent-renewal") {
		settings.persistentRenewal =
			typeof entry.data === "string" ? { target: entry.data, entryId: entry.id } : undefined;
	} else if (entry.type === "model_change") {
		settings.model = { provider: entry.provider, modelId: entry.modelId };
	} else if (entry.type === "message" && isValidSessionMessage(entry.message) && entry.message.role === "assistant") {
		settings.model = { provider: entry.message.provider, modelId: entry.message.model };
		settings.hiddenToolDeclarations = receiptVisibilityChange(entry) ?? settings.hiddenToolDeclarations;
	}
}

/**
 * Project one selected session entry into LLM/runtime messages.
 * Plain custom entries are display/state entries and do not participate in context.
 */
export function sessionEntryToContextMessages(entry: SessionEntry): AgentMessage[] {
	if (entry.type === "message") {
		const message = entry.message;
		if (!isValidSessionMessage(message)) return [];
		// Session files are parsed without validation; old versions, forks, or
		// hand-edited files can contain messages with null/missing content.
		if (message.role === "system" && message.content == null) return [{ ...message, content: "" }];
		if (
			(message.role === "user" || message.role === "assistant" || message.role === "toolResult") &&
			message.content == null
		) {
			return [{ ...message, content: [] }];
		}
		return [message];
	}
	if (entry.type === "custom_message") {
		return [
			createCustomMessage(
				entry.customType,
				entry.content ?? [],
				entry.display,
				entry.details,
				entry.timestamp,
				entry.origin,
			),
		];
	}
	if (entry.type === "branch_summary" && entry.summary) {
		return [createBranchSummaryMessage(entry.summary, entry.fromId, entry.timestamp)];
	}
	if (entry.type === "compaction") {
		return [
			...(entry.systemMessage ? [entry.systemMessage] : []),
			...(entry.toolUpdate ? [entry.toolUpdate] : []),
			createCompactionSummaryMessage(entry.summary, entry.tokensBefore, entry.timestamp),
		];
	}
	return [];
}

/**
 * Prompt and tool state that a compaction entry carries into the compacted context.
 *
 * Providers send the tool list of the leading system message at the start of every request and
 * cache the request from there. So `systemMessage` keeps the tool list of the first system message
 * of `messages`, unchanged, and `toolUpdate` restates the tools that differ from it. A context
 * that is compacted again keeps the same list, and its update keeps the definitions it already had
 * in their order, followed by the newer ones. The prompt text and sections of `systemMessage` are
 * the current ones. Replaying both messages gives the prompt and the post-compaction active tools
 * in order (matching every system message of `messages` minus any `prunedToolNames`).
 *
 * The first system message is not always the first message: a message that an extension sent
 * before the first prompt is stored ahead of the system message that the first prompt declares.
 */
function getCompactionSystemState(
	messages: readonly AgentMessage[],
	timestamp: number,
	prunedToolNames?: ReadonlySet<string>,
): Pick<CompactionEntry, "systemMessage" | "toolUpdate"> {
	const leading = messages.find((message): message is SystemMessage => message.role === "system");
	const current = getCurrentSystemMessage(messages);
	// Both are missing only when the context has no system message.
	if (!leading || !current) return {};
	const currentTools = prunedToolNames?.size
		? (current.toolsAdded ?? []).filter((tool) => !prunedToolNames.has(tool.name))
		: (current.toolsAdded ?? []);
	const { toolsAdded, toolsRemoved } = getNetToolChanges(leading.toolsAdded ?? [], currentTools);
	return {
		systemMessage: {
			role: "system",
			content: current.content,
			...(current.sections ? { sections: current.sections } : {}),
			...(leading.toolsAdded ? { toolsAdded: leading.toolsAdded } : {}),
			timestamp,
		},
		...(toolsAdded.length > 0 || toolsRemoved.length > 0
			? {
					toolUpdate: {
						role: "system",
						content: "",
						...(toolsAdded.length > 0 ? { toolsAdded } : {}),
						...(toolsRemoved.length > 0 ? { toolsRemoved } : {}),
						timestamp,
					},
				}
			: {}),
	};
}

/**
 * Build the active, compaction-aware session entry list.
 *
 * This follows the current leaf path. If the path contains compaction entries,
 * the latest compaction is represented by the compaction entry itself, followed
 * by the kept entries starting at firstKeptEntryId and all entries after the
 * compaction entry. Older summarized entries are omitted.
 */
export function buildContextEntries(
	entries: SessionEntry[],
	leafId?: string | null,
	byId?: Map<string, SessionEntry>,
): SessionEntry[] {
	return withoutSummaryPosition(buildBranchContext(buildSessionPath(entries, leafId, byId)).contextEntries);
}

/** A compaction entry whose compacted context starts with a provider summary block. */
type SummaryBlockEntry = CompactionEntry & {
	systemMessage: SystemMessage;
	providerSummary: CompactionProviderSummary & { block: JsonObject };
};

function hasSummaryBlock(entry: SessionEntry | undefined): entry is SummaryBlockEntry {
	return (
		entry?.type === "compaction" && entry.providerSummary?.block !== undefined && entry.systemMessage !== undefined
	);
}

/**
 * The prefix removed by a compaction at `firstKeptEntryId`, even when the block covers more:
 * every message before the first kept message that is not a system message. Undefined when the
 * projection has no such kept message.
 */
export function getMessagesBeforeKept(
	projection: ReadonlySessionProjection,
	firstKeptEntryId: string | null,
): AgentMessage[] | undefined {
	const firstKept = projection.entries.findLastIndex((entry) => entry.sourceEntry.id === firstKeptEntryId);
	if (firstKept < 0) return undefined;
	const offset = projection.entries.slice(0, firstKept).reduce((count, entry) => count + entry.messages.length, 0);
	const index = projection.messages.findIndex((message, at) => at >= offset && message.role !== "system");
	return index < 0 ? undefined : projection.messages.slice(0, index);
}

/**
 * Prompt and tool state of a compaction entry whose compacted context starts with a provider
 * summary block. `providerSummary` is the record of the request that returned the block.
 *
 * The provider reads the kept reasoning only below the prompt and tools it was written under. So
 * `systemMessage` is the leading system message of the context before the compaction, unchanged:
 * it keeps the first tool list, as {@link getCompactionSystemState} does, and also the prompt it
 * had, where that function stores the current one. Tool changes among the kept entries stay in
 * place, and `providerSummary` names the tools that the summarized messages changed. When
 * compaction prunes idle search-loaded tools, `toolUpdate` records their `toolsRemoved` after
 * the compaction summary so the signed prefix stays unchanged while the pruned loadout is
 * durable immediately across resume and tree navigation.
 */
function getSummaryBlockSystemState(
	projection: ReadonlySessionProjection,
	firstKeptEntryId: string | null,
	providerSummary: CompactionProviderSummary,
	timestamp: number,
	prunedToolNames?: ReadonlySet<string>,
): Pick<CompactionEntry, "systemMessage" | "providerSummary" | "toolUpdate"> {
	const lead = getInitialSystemMessage(projection.messages);
	// Tool changes inside the retained tail replay in place, even when the block includes them.
	const prefix = getMessagesBeforeKept(projection, firstKeptEntryId);
	if (!lead) throw new Error("A provider summary block needs a leading system message");
	if (!prefix && providerSummary.scope !== "window") throw new Error("A prefix summary block needs a kept message");
	// The context before the compaction may itself start with an earlier block.
	const { providerSummary: _earlierBlock, ...systemMessage } = lead;
	const { toolsAdded, toolsRemoved } = getNetToolChanges(
		lead.toolsAdded ?? [],
		getCurrentTools(prefix ?? projection.messages),
	);
	const prunedRemovals = prunedToolNames?.size
		? getCurrentTools(projection.messages)
				.filter((tool) => prunedToolNames.has(tool.name))
				.map((tool) => ({ name: tool.name }))
		: [];
	return {
		systemMessage,
		providerSummary: {
			...providerSummary,
			...(toolsAdded.length > 0 ? { toolsAdded } : {}),
			...(toolsRemoved.length > 0 ? { toolsRemoved } : {}),
		},
		...(prunedRemovals.length > 0
			? {
					toolUpdate: {
						role: "system",
						content: "",
						toolsRemoved: prunedRemovals,
						timestamp,
					},
				}
			: {}),
	};
}

/**
 * The internal entry list names a compaction with a summary block twice: first for the block, and
 * again after the kept entries, where its summary stands. Callers get each entry once.
 */
function withoutSummaryPosition(contextEntries: SessionEntry[]): SessionEntry[] {
	const [compaction] = contextEntries;
	return hasSummaryBlock(compaction)
		? contextEntries.filter((entry, index) => index === 0 || entry !== compaction)
		: contextEntries;
}

function contributesConversation(entry: SessionEntry): boolean {
	return (
		(entry.type === "message" && isValidSessionMessage(entry.message) && entry.message.role !== "system") ||
		entry.type === "custom_message" ||
		(entry.type === "branch_summary" && !!entry.summary)
	);
}

/**
 * A plain compaction starts a fresh suffix of the raw path, moving its checkpoint to
 * the front and dropping earlier system messages. A provider block can only shorten
 * that suffix. Its summary remains at its raw position, including across later blocks,
 * so the last occurrence of its ID is always there, never at the leading checkpoint.
 */
function buildBranchContext(path: SessionEntry[]): Pick<ActiveBranch, "contextEntries" | "settings"> {
	const settings: SessionContextSettings = { thinkingLevel: "off", model: null, persistent: false };
	const latest = getLatestCompactionEntry(path);
	if (!latest) {
		for (const entry of path) applySessionContextSettings(settings, entry);
		return { contextEntries: path.slice(), settings };
	}

	const positions = new Map<string, number>();
	const omitted = new Set<string>();
	let lastConversation = -1;
	let start = 0;
	let plain = -1;
	let keepPlain = false;
	let block = -1;
	for (let i = 0; i < path.length; i++) {
		const entry = path[i];
		applySessionContextSettings(settings, entry);
		if (entry.type === "compaction") {
			if (entry === latest) settings.hiddenToolDeclarationsAtCheckpoint = settings.hiddenToolDeclarations;
			const kept = positions.get(entry.firstKeptEntryId) ?? -1;
			const keepsCheckpoint: boolean = keepPlain && kept === plain;
			const first = path[kept];
			const inSuffix =
				kept >= start &&
				kept !== plain &&
				!(
					kept < plain &&
					first.type === "message" &&
					isValidSessionMessage(first.message) &&
					first.message.role === "system"
				);
			// A renewal survives only if the previous projection still has a non-system
			// contribution at or after the boundary. Never hydrate discarded content here.
			if (
				settings.persistentRenewal &&
				!keepsCheckpoint &&
				!(inSuffix && kept <= Math.max(block, lastConversation))
			) {
				settings.persistentRenewal = undefined;
			}
			if (hasSummaryBlock(entry)) {
				if (!keepsCheckpoint) start = inSuffix ? kept : i;
				keepPlain = keepsCheckpoint;
				block = i;
			} else {
				start = kept < 0 ? i + 1 : kept;
				plain = i;
				keepPlain = true;
				block = -1;
			}
		} else if (contributesConversation(entry)) {
			lastConversation = i;
		} else if (entry.type === "context_edit") {
			const target = positions.get(entry.targetId);
			if (entry.replacement === null) {
				omitted.add(entry.targetId);
				while (
					lastConversation >= 0 &&
					(omitted.has(path[lastConversation].id) || !contributesConversation(path[lastConversation]))
				) {
					lastConversation--;
				}
			} else if (target !== undefined) {
				omitted.delete(entry.targetId);
				lastConversation = Math.max(lastConversation, target);
			}
		}
		positions.set(entry.id, i);
	}

	const contextEntries: SessionEntry[] = [];
	if (block >= 0) contextEntries.push(latest);
	if (keepPlain) contextEntries.push(path[plain]);
	for (let i = start; i < path.length; i++) {
		const entry = path[i];
		if (
			i === plain ||
			(i < plain &&
				entry.type === "message" &&
				isValidSessionMessage(entry.message) &&
				entry.message.role === "system")
		)
			continue;
		contextEntries.push(entry);
	}
	return { contextEntries, settings };
}

/** Project one entry into model-visible messages, applying its latest context edit if any. */
export function projectContextEntry(entry: SessionEntry, edit: ContextEditEntry | undefined): AgentMessage[] {
	const messages = sessionEntryToContextMessages(entry);
	if (!edit) return messages;
	const replacement = edit.replacement;
	if (replacement === null) return [];

	return messages.map((message) => {
		if (
			message.role !== "user" &&
			message.role !== "assistant" &&
			message.role !== "toolResult" &&
			message.role !== "custom"
		) {
			return message;
		}
		const content =
			(message.role === "assistant" || message.role === "toolResult") && typeof replacement.content === "string"
				? [{ type: "text" as const, text: replacement.content }]
				: replacement.content;
		return { ...message, content } as AgentMessage;
	});
}

/** Build provenance-preserving, compaction-aware model context. */
export function buildSessionProjection(
	entries: SessionEntry[],
	leafId?: string | null,
	byId?: Map<string, SessionEntry>,
): SessionProjection {
	const path = buildSessionPath(entries, leafId, byId);
	const { contextEntries, settings } = buildBranchContext(path);
	return projectContextEntries(contextEntries, settings);
}

function projectContextEntries(
	contextEntries: SessionEntry[],
	{ thinkingLevel, model, hiddenToolDeclarationsAtCheckpoint }: SessionContextSettings,
): SessionProjection {
	const edits = new Map<string, ContextEditEntry>();
	for (const entry of contextEntries) {
		if (entry.type === "context_edit") edits.set(entry.targetId, entry);
	}
	const [newest] = contextEntries;
	const projected = hasSummaryBlock(newest)
		? projectSummaryBlockEntries(newest, contextEntries, edits)
		: contextEntries.map(
				(sourceEntry, index): ProjectedSessionEntry => ({
					sourceEntry,
					// buildContextEntries() may retain an older compaction entry because its
					// raw ID lies inside the newest retained range. Only the newest compaction
					// at index zero contributes a checkpoint and summary.
					messages:
						sourceEntry.type === "compaction" && index > 0
							? []
							: projectContextEntry(sourceEntry, edits.get(sourceEntry.id)),
				}),
			);
	const checkpoint = newest?.type === "compaction" ? newest.id : undefined;
	const projectedEntries =
		checkpoint || edits.size > 0 ? markStaleContextUsage(projected, edits, checkpoint) : projected;
	let hidden: readonly string[] | undefined;
	return {
		entries: projectedEntries,
		messages: projectedEntries.flatMap(({ sourceEntry, messages }) => {
			if (checkpoint !== undefined && sourceEntry.parentId === checkpoint)
				hidden = hiddenToolDeclarationsAtCheckpoint;
			hidden = receiptVisibilityChange(sourceEntry) ?? hidden;
			for (const message of messages) {
				if (hidden && message.role === "assistant") bindToolVisibility(message, hidden);
			}
			return messages;
		}),
		thinkingLevel,
		model: model && { ...model },
	};
}

/**
 * At a receipt's source position, compare each target's then-current contribution with its final one.
 * Track differences by entry, because an omitted target is absent from the messages but still changes
 * what later replies measured. A new reply after the edits measures the edited prefix.
 */
function markStaleContextUsage(
	entries: ProjectedSessionEntry[],
	edits: Map<string, ContextEditEntry>,
	checkpoint: string | undefined,
): ProjectedSessionEntry[] {
	const targets = new Map<string, { sourceEntry: SessionEntry; messages: Message[] }>();
	const changed = new Set<string>();
	let pastCheckpoint = checkpoint === undefined;
	return entries.map((projected) => {
		const { sourceEntry, messages } = projected;
		// The checkpoint may be moved ahead of the retained entries. Its first child
		// still identifies the first entry written in the compacted context, even at equal times.
		if (sourceEntry.parentId === checkpoint) pastCheckpoint = true;
		if (edits.has(sourceEntry.id)) {
			const replay = convertToLlm(messages);
			targets.set(sourceEntry.id, { sourceEntry, messages: replay });
			if (!isDeepStrictEqual(convertToLlm(projectContextEntry(sourceEntry, undefined)), replay)) {
				changed.add(sourceEntry.id);
			}
		}
		if (sourceEntry.type === "context_edit") {
			const { targetId } = sourceEntry;
			const target = targets.get(targetId);
			if (
				target &&
				(sourceEntry === edits.get(targetId) ||
					isDeepStrictEqual(convertToLlm(projectContextEntry(target.sourceEntry, sourceEntry)), target.messages))
			) {
				changed.delete(targetId);
			} else if (target) {
				changed.add(targetId);
			}
		}
		if (
			(pastCheckpoint && changed.size === 0) ||
			sourceEntry.type !== "message" ||
			messages[0]?.role !== "assistant"
		) {
			return projected;
		}
		return {
			sourceEntry,
			messages: messages.map((message) =>
				message.role === "assistant" ? withoutContextUsageAnchor(message) : message,
			),
		};
	});
}

/**
 * Project a context that starts with a provider summary block: the leading system message with the
 * block, the tools the summarized conversation changed, the kept entries, the summary (followed by
 * any post-summary `toolUpdate` pruning idle search-loaded tools), then the entries after the
 * compaction.
 */
function projectSummaryBlockEntries(
	compaction: SummaryBlockEntry,
	contextEntries: SessionEntry[],
	edits: Map<string, ContextEditEntry>,
): ProjectedSessionEntry[] {
	const { systemMessage, providerSummary } = compaction;
	const { provider, api, model, block, scope, cacheIdentity, usage, toolsAdded, toolsRemoved } = providerSummary;
	const timestamp = new Date(compaction.timestamp).getTime();
	const outputTokens = usage?.output && usage.output > 0 ? usage.output : undefined;
	const lead: AgentMessage[] = [
		{
			...systemMessage,
			providerSummary: {
				provider,
				api,
				model,
				block,
				...(scope !== undefined ? { scope } : {}),
				timestamp,
				...(cacheIdentity !== undefined ? { cacheIdentity } : {}),
				...(outputTokens !== undefined ? { outputTokens } : {}),
			},
		},
	];
	if (toolsAdded || toolsRemoved) {
		lead.push({
			role: "system",
			content: "",
			...(toolsAdded ? { toolsAdded } : {}),
			...(toolsRemoved ? { toolsRemoved } : {}),
			timestamp,
		});
	}
	// System messages before the first kept message belong to the request the block summarizes.
	let keptStarted = false;
	return contextEntries.map((sourceEntry, index): ProjectedSessionEntry => {
		if (index === 0) return { sourceEntry, messages: lead };
		let messages: AgentMessage[];
		if (sourceEntry.type !== "compaction") {
			messages = projectContextEntry(sourceEntry, edits.get(sourceEntry.id));
		} else if (sourceEntry.providerSummary?.block) {
			// This entry's summary, or the summary of an earlier block that the kept turns followed.
			messages = projectContextEntry(sourceEntry, edits.get(sourceEntry.id)).filter(
				(message) => message.role !== "system",
			);
		} else {
			messages = [];
		}
		if (!keptStarted) {
			messages = messages.filter((message) => message.role !== "system");
			keptStarted = messages.length > 0;
		}
		if (sourceEntry === compaction && scope === "window") {
			messages.unshift({ role: "system", content: "", providerSummaryBoundary: true, timestamp });
		}
		if (sourceEntry.type === "compaction" && sourceEntry.providerSummary?.block && sourceEntry.toolUpdate) {
			messages.push(sourceEntry.toolUpdate);
		}
		return { sourceEntry, messages };
	});
}

/** Build the finalized model context from the canonical session projection. */
export function buildSessionContext(
	entries: SessionEntry[],
	leafId?: string | null,
	byId?: Map<string, SessionEntry>,
): SessionContext {
	const { messages, thinkingLevel, model } = buildSessionProjection(entries, leafId, byId);
	return { messages, thinkingLevel, model };
}

/**
 * Compute the default session directory for a cwd.
 * Encodes cwd into a safe directory name under ~/.pi/agent/sessions/.
 */
export function getDefaultSessionDirPath(cwd: string, agentDir: string = getDefaultAgentDir()): string {
	const resolvedCwd = resolvePath(cwd);
	const resolvedAgentDir = resolvePath(agentDir);
	const safePath = `--${resolvedCwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
	return join(resolvedAgentDir, "sessions", safePath);
}

export function getDefaultSessionDir(cwd: string, agentDir: string = getDefaultAgentDir()): string {
	const sessionDir = getDefaultSessionDirPath(cwd, agentDir);
	if (!existsSync(sessionDir)) {
		mkdirSync(sessionDir, { recursive: true });
	}
	return sessionDir;
}

const SESSION_IO_BUFFER_SIZE = 1024 * 1024;
const SESSION_HEADER_READ_BUFFER_SIZE = 4096;
/** Bound synchronous header discovery while allowing large cwd and custom metadata fields. */
const MAX_SESSION_HEADER_SCAN_BYTES = 1024 * 1024;
const SESSION_INDEX_FILENAME = ".session-index.json";
const MAX_FIRST_MESSAGE_PREVIEW_CODE_POINTS = 512;

interface SessionIndexStat {
	ino: number;
	size: number;
	mtimeMs: number;
	ctimeMs: number;
}

interface ValidSessionIndexEntry extends SessionIndexStat {
	valid: true;
	id: string;
	cwd: string;
	name?: string;
	parentSessionPath?: string;
	createdMs: number;
	lastActivityTime?: number;
	messageCount: number;
	firstMessage: string;
}

interface InvalidSessionIndexEntry extends SessionIndexStat {
	valid: false;
}

type SessionIndexEntry = ValidSessionIndexEntry | InvalidSessionIndexEntry;

class SessionFileTruncatedError extends Error {
	constructor() {
		super("Session file was truncated during incremental read");
		this.name = "SessionFileTruncatedError";
	}
}

function truncateFirstMessagePreview(text: string): string {
	if (text.length <= MAX_FIRST_MESSAGE_PREVIEW_CODE_POINTS) return text;
	const bounded = text.slice(0, MAX_FIRST_MESSAGE_PREVIEW_CODE_POINTS * 2);
	const codePoints = Array.from(bounded);
	return codePoints.length > MAX_FIRST_MESSAGE_PREVIEW_CODE_POINTS
		? codePoints.slice(0, MAX_FIRST_MESSAGE_PREVIEW_CODE_POINTS).join("")
		: bounded;
}

function isFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

function indexStatMatches(cached: SessionIndexStat, stats: Stats): boolean {
	return (
		cached.ino === stats.ino &&
		cached.size === stats.size &&
		cached.mtimeMs === stats.mtimeMs &&
		cached.ctimeMs === stats.ctimeMs
	);
}

function parseSessionIndexEntry(value: unknown): SessionIndexEntry | null {
	if (!value || typeof value !== "object") return null;
	const candidate = value as Record<string, unknown>;
	if (
		!isFiniteNumber(candidate.ino) ||
		!isFiniteNumber(candidate.size) ||
		candidate.size < 0 ||
		!isFiniteNumber(candidate.mtimeMs) ||
		!isFiniteNumber(candidate.ctimeMs)
	) {
		return null;
	}
	if (candidate.valid === false) {
		return {
			valid: false,
			ino: candidate.ino,
			size: candidate.size,
			mtimeMs: candidate.mtimeMs,
			ctimeMs: candidate.ctimeMs,
		};
	}
	if (
		candidate.valid !== true ||
		typeof candidate.id !== "string" ||
		typeof candidate.cwd !== "string" ||
		!isFiniteNumber(candidate.createdMs) ||
		!isFiniteNumber(candidate.messageCount) ||
		candidate.messageCount < 0 ||
		typeof candidate.firstMessage !== "string"
	) {
		return null;
	}
	if (candidate.name !== undefined && typeof candidate.name !== "string") return null;
	if (candidate.parentSessionPath !== undefined && typeof candidate.parentSessionPath !== "string") return null;
	if (candidate.lastActivityTime !== undefined && !isFiniteNumber(candidate.lastActivityTime)) return null;
	if ("allMessagesText" in candidate) return null;

	return {
		valid: true,
		ino: candidate.ino,
		size: candidate.size,
		mtimeMs: candidate.mtimeMs,
		ctimeMs: candidate.ctimeMs,
		id: candidate.id,
		cwd: candidate.cwd,
		...(candidate.name !== undefined ? { name: candidate.name } : {}),
		...(candidate.parentSessionPath !== undefined ? { parentSessionPath: candidate.parentSessionPath } : {}),
		createdMs: candidate.createdMs,
		...(candidate.lastActivityTime !== undefined ? { lastActivityTime: candidate.lastActivityTime } : {}),
		messageCount: candidate.messageCount,
		firstMessage: truncateFirstMessagePreview(candidate.firstMessage),
	};
}

function parseSessionIndex(content: string): { entries: Record<string, SessionIndexEntry>; dirty: boolean } {
	try {
		const parsed: unknown = JSON.parse(content);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			return { entries: {}, dirty: true };
		}
		const root = parsed as Record<string, unknown>;
		const rawEntries =
			root.entries && typeof root.entries === "object" && !Array.isArray(root.entries)
				? (root.entries as Record<string, unknown>)
				: root;
		let dirty = rawEntries !== root;
		const entries: Record<string, SessionIndexEntry> = {};
		for (const [fileName, rawEntry] of Object.entries(rawEntries)) {
			if (!fileName.endsWith(".jsonl")) {
				dirty = true;
				continue;
			}
			const entry = parseSessionIndexEntry(rawEntry);
			if (!entry) {
				dirty = true;
				continue;
			}
			entries[fileName] = entry;
		}
		return { entries, dirty };
	} catch {
		return { entries: {}, dirty: true };
	}
}

async function readSessionIndex(
	dir: string,
): Promise<{ entries: Record<string, SessionIndexEntry>; dirty: boolean; hadFile: boolean }> {
	const indexPath = join(dir, SESSION_INDEX_FILENAME);
	try {
		const content = await readFile(indexPath, "utf8");
		const parsed = parseSessionIndex(content);
		return { ...parsed, hadFile: true };
	} catch {
		return { entries: {}, dirty: false, hadFile: false };
	}
}

function readSessionIndexSync(dir: string): Record<string, SessionIndexEntry> {
	const indexPath = join(dir, SESSION_INDEX_FILENAME);
	try {
		return parseSessionIndex(readFileSync(indexPath, "utf8")).entries;
	} catch {
		return {};
	}
}

function writeSessionIndex(dir: string, entries: Record<string, SessionIndexEntry>): void {
	try {
		atomicWriteFileSync(join(dir, SESSION_INDEX_FILENAME), JSON.stringify(entries), 0o600, { fsync: false });
	} catch {
		// Index persistence is an optimization; listing still succeeds if the directory is read-only.
	}
}

function sessionInfoFromIndexEntry(filePath: string, entry: ValidSessionIndexEntry): SessionInfo {
	const created = new Date(entry.createdMs);
	const modified =
		typeof entry.lastActivityTime === "number" && entry.lastActivityTime > 0
			? new Date(entry.lastActivityTime)
			: !Number.isNaN(created.getTime())
				? created
				: new Date(entry.mtimeMs);
	return {
		path: filePath,
		id: entry.id,
		cwd: entry.cwd,
		name: entry.name,
		parentSessionPath: entry.parentSessionPath,
		created,
		modified,
		messageCount: entry.messageCount,
		firstMessage: entry.firstMessage || "(no messages)",
		allMessagesText: "",
		isSummary: true,
	};
}

class SessionHeaderScanLimitError extends Error {
	constructor(filePath: string) {
		super(`Session header exceeds ${MAX_SESSION_HEADER_SCAN_BYTES}-byte scan limit: ${filePath}`);
		this.name = "SessionHeaderScanLimitError";
	}
}

function parseSessionEntryLine(line: string | Buffer, skippedParents?: Map<string, string | null>): FileEntry | null {
	try {
		const entry: unknown =
			typeof line === "string"
				? line.trim() && JSON.parse(line)
				: parseDeferredJournalLine(line, 0, undefined, (slice) => slice.toString("utf8"));
		if (isValidParsedEntry(entry)) return entry;
		if (skippedParents) recordSkippedEntryParent(entry, skippedParents);
		return null;
	} catch {
		// Skip malformed lines
		return null;
	}
}

/** Current journals stream in physical order. Older formats need the full array to migrate parent links. */
function visitForkSource(
	path: string,
	agentDir: string | undefined,
	visit: (entry: FileEntry, bytes?: Buffer) => void,
): void {
	const invalid = () => new Error(`Cannot fork: source session file is empty or invalid: ${path}`);
	if (!existsSync(path)) throw invalid();
	let entries: FileEntry[] = [];
	const skippedParents = new Map<string, string | null>();
	if (isCompressedOrJsonSessionFile(path)) {
		entries = parseExportedSessionFile(path);
	} else {
		const store = resolveJournalBlobStore(path, agentDir);
		const decoder = new JournalEntryDecoder();
		let header: SessionHeader | undefined;
		visitJournalLines(path, store, (bytes) => {
			const entry = parseSessionEntryLine(bytes.toString("utf8"), skippedParents);
			if (!entry) return;
			if (!header) {
				if (entry.type !== "session" || typeof entry.id !== "string") throw invalid();
				header = entry;
			} else if (entry.type === "session") return;
			const decoded = decoder.hydrate(entry);
			// Inline data is already in hand; don't create source spans only to reopen them while copying.
			const stored = decoded.type === "session" ? decoded : deferJournalBlobs(decoded, store);
			if (header.version === CURRENT_SESSION_VERSION) {
				let parentReconnected = false;
				if (
					stored.type !== "session" &&
					typeof stored.parentId === "string" &&
					skippedParents.has(stored.parentId)
				) {
					stored.parentId = resolveSurvivingParentId(stored.parentId, skippedParents);
					parentReconnected = true;
				}
				const numbersChanged = normalizeJournalNumbersInPlace(stored);
				visit(stored, numbersChanged || parentReconnected ? undefined : bytes);
			} else {
				entries.push(stored);
			}
		});
		if (header?.version === CURRENT_SESSION_VERSION) return;
	}
	if (!entries.length) throw invalid();
	const header = entries.find((entry) => entry.type === "session");
	if (!header) throw new Error(`Cannot fork: source session has no header: ${path}`);
	reconnectSkippedParents(entries, skippedParents);
	migrateToCurrentVersion(entries);
	visit(header);
	for (const entry of entries) if (entry.type !== "session") visit(entry);
}

/** Exported for testing */
export function loadEntriesFromFile(filePath: string, agentDir?: string, customSessionDir?: string): FileEntry[] {
	return readJournalEntries(filePath, undefined, agentDir, customSessionDir);
}

export function readJournalEntries(
	filePath: string,
	images?: "defer",
	agentDir?: string,
	customSessionDir?: string,
): FileEntry[] {
	const resolvedFilePath = resolvePath(filePath);
	if (!existsSync(resolvedFilePath)) return [];
	return readResolvedJournalEntries(
		resolvedFilePath,
		images,
		resolveJournalBlobStore(resolvedFilePath, agentDir, customSessionDir),
	);
}

function entryHasMutablePayload(entry: FileEntry): boolean {
	return (
		entry.type === "message" ||
		entry.type === "usage" ||
		entry.type === "custom" ||
		entry.type === "custom_message" ||
		entry.type === "compaction" ||
		entry.type === "branch_summary" ||
		entry.type === "context_edit"
	);
}

function isBlankJournalLine(decoded: string, offset: number): boolean {
	const line = offset === 0 ? decoded.replace(/^\uFEFF/, "") : decoded;
	return line.trim().length === 0;
}

interface LoadedJournalEntries {
	entries: FileEntry[];
	lineDigests: JournalLineDigests | undefined;
}

function readResolvedJournalEntries(
	resolvedFilePath: string,
	images: "defer" | undefined,
	blobStore: Journal["blobStore"],
): FileEntry[] {
	return readResolvedJournalEntriesWithDigests(resolvedFilePath, images, blobStore).entries;
}

function readResolvedJournalEntriesWithDigests(
	resolvedFilePath: string,
	images: "defer" | undefined,
	blobStore: Journal["blobStore"],
): LoadedJournalEntries {
	const entries: FileEntry[] = [];
	const skippedParents = new Map<string, string | null>();
	const decoder = new JournalEntryDecoder();
	const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
	const history = new JournalHistory();
	const recordDigests = images === "defer";
	const lines: JournalLineDigest[] = [];
	const byEntry = new WeakMap<FileEntry, JournalLineDigest>();
	let clean = recordDigests;
	const decodeUtf8 = (slice: Buffer): string => {
		if (!clean) return slice.toString("utf8");
		try {
			return strictUtf8.decode(slice);
		} catch {
			clean = false;
			return slice.toString("utf8");
		}
	};
	const recordLine = (bytes: Buffer, offset: number, entry: FileEntry): void => {
		if (!clean) return;
		const digest: JournalLineDigest = {
			offset,
			byteLength: bytes.length,
			crc32: crc32(bytes),
			id: entry.id,
			entry,
			needsContentVerify: false,
			wasDeferredHistory: false,
		};
		lines.push(digest);
		byEntry.set(entry, digest);
	};
	const descriptor = visitJournalLines(resolvedFilePath, blobStore, (bytes, offset, journal) => {
		const header = entries[0];
		// Migrations operate on complete records before atomically publishing the upgraded journal.
		if (images && header?.type === "session" && header.version === CURRENT_SESSION_VERSION) {
			try {
				const deferred = parseDeferredJournalLine(bytes, offset, journal, decodeUtf8);
				if (isValidParsedEntry(deferred)) {
					const hydrated = decoder.hydrate(deferred);
					entries.push(hydrated);
					history.track(deferred, bytes, offset, journal.path);
					recordLine(bytes, offset, hydrated);
				} else {
					recordSkippedEntryParent(deferred, skippedParents);
					if (!isBlankJournalLine(decodeUtf8(bytes), offset)) {
						clean = false;
					}
				}
			} catch (error) {
				// Skip malformed JSON lines; propagate non-parse errors rather than dropping valid records.
				if (!(error instanceof SyntaxError)) throw error;
				clean = false;
			}
			return;
		}
		const decodedLine = decodeUtf8(bytes);
		const entry = parseSessionEntryLine(decodedLine, skippedParents);
		if (entry) {
			const decoded = decoder.hydrate(entry);
			if (decoded.type === "session") {
				entries.push(decoded);
				recordLine(bytes, offset, decoded);
			} else {
				const deferred = deferJournalBlobs(decoded, blobStore);
				const finalEntry = images ? deferred : materializeJournalEntry(deferred);
				entries.push(finalEntry);
				recordLine(bytes, offset, finalEntry);
			}
		} else if (!isBlankJournalLine(decodedLine, offset)) {
			clean = false;
		}
	});

	// Reading the records does not repair a missing final newline.
	if (entries.length === 0) return { entries, lineDigests: undefined };
	const header = entries[0];
	if (header.type !== "session" || typeof (header as { id?: unknown }).id !== "string") {
		return { entries: [], lineDigests: undefined };
	}

	reconnectSkippedParents(entries, skippedParents);

	if (clean) {
		for (const line of lines) {
			line.wasDeferredHistory = hasDeferredJournalHistory(line.entry);
		}
	}
	return {
		entries,
		lineDigests: clean
			? { dev: descriptor.dev, ino: descriptor.ino, blobStoreDir: blobStore.dir, lines, byEntry }
			: undefined,
	};
}

/**
 * Inspect a physical line while searching for the first parsed session entry.
 * Blank and malformed lines are skipped to match loadEntriesFromFile().
 * Returns undefined to keep scanning, null for a parsed non-header entry, or the header.
 */
function parseSessionHeaderCandidate(line: string): SessionHeader | null | undefined {
	if (!line.trim()) return undefined;
	const entry = parseSessionEntryLine(line);
	if (!entry) return undefined;
	if (entry.type !== "session" || typeof (entry as { id?: unknown }).id !== "string") return null;
	return entry;
}

function readSessionHeader(filePath: string): SessionHeader | null {
	const fd = openSync(filePath, "r");
	try {
		const decoder = new StringDecoder("utf8");
		const buffer = Buffer.allocUnsafe(SESSION_HEADER_READ_BUFFER_SIZE);
		const lineChunks: string[] = [];
		let scannedBytes = 0;

		while (scannedBytes < MAX_SESSION_HEADER_SCAN_BYTES) {
			const readLength = Math.min(buffer.length, MAX_SESSION_HEADER_SCAN_BYTES - scannedBytes);
			const bytesRead = readSync(fd, buffer, 0, readLength, null);
			if (bytesRead === 0) {
				lineChunks.push(decoder.end());
				return parseSessionHeaderCandidate(lineChunks.join("")) ?? null;
			}
			scannedBytes += bytesRead;

			const chunk = decoder.write(buffer.subarray(0, bytesRead));
			let lineStart = 0;
			let newlineIndex = chunk.indexOf("\n", lineStart);
			while (newlineIndex !== -1) {
				lineChunks.push(chunk.slice(lineStart, newlineIndex));
				const header = parseSessionHeaderCandidate(lineChunks.join(""));
				if (header !== undefined) return header;
				lineChunks.length = 0;
				lineStart = newlineIndex + 1;
				newlineIndex = chunk.indexOf("\n", lineStart);
			}
			lineChunks.push(chunk.slice(lineStart));
		}

		// Probe for EOF so a final header without a newline is allowed when it ends
		// exactly at the scan limit. Any additional byte exceeds the bounded scan.
		const probe = Buffer.allocUnsafe(1);
		if (readSync(fd, probe, 0, probe.length, null) === 0) {
			lineChunks.push(decoder.end());
			return parseSessionHeaderCandidate(lineChunks.join("")) ?? null;
		}
		throw new SessionHeaderScanLimitError(filePath);
	} finally {
		closeSync(fd);
	}
}

function readSessionHeaderForDiscovery(filePath: string): SessionHeader | null {
	try {
		return readSessionHeader(filePath);
	} catch {
		// Discovery is best-effort: unreadable or oversized files are not sessions,
		// and one corrupt file must not prevent other sessions from being found.
		return null;
	}
}

export function getSessionHeaderCwd(header: SessionHeader): string | undefined {
	const cwd = (header as { cwd?: unknown }).cwd;
	return typeof cwd === "string" ? cwd : undefined;
}

function sessionCwdMatches(cwd: string | undefined, resolvedCwd: string): boolean {
	return cwd !== undefined && cwd !== "" && pathsEqual(resolvePath(cwd), resolvedCwd);
}

/** Exported for testing */
export function findMostRecentSession(sessionDir: string, cwd?: string): string | null {
	const resolvedSessionDir = normalizePath(sessionDir);
	const resolvedCwd = cwd ? resolvePath(cwd) : undefined;
	try {
		const files: Array<{ path: string; mtime: number }> = [];
		for (const file of readdirSync(resolvedSessionDir)) {
			if (!file.endsWith(".jsonl")) continue;
			const path = join(resolvedSessionDir, file);
			try {
				files.push({ path, mtime: statSync(path).mtimeMs });
			} catch {
				// Skip broken symlinks, concurrently removed files, or inaccessible candidates.
			}
		}
		files.sort((a, b) => b.mtime - a.mtime);

		for (const { path } of files) {
			const header = readSessionHeaderForDiscovery(path);
			if (header && (!resolvedCwd || sessionCwdMatches(getSessionHeaderCwd(header), resolvedCwd))) return path;
		}
		return null;
	} catch {
		// Directory access and stat races make recent-session discovery unavailable.
		return null;
	}
}

function isMessageWithContent(message: AgentMessage): message is Message {
	return isValidSessionMessage(message) && "content" in message;
}

function extractTextContent(message: Message): string {
	const content = message.content;
	if (typeof content === "string") {
		return content;
	}
	if (!Array.isArray(content)) {
		return "";
	}
	return content
		.filter((block): block is TextContent => typeof block === "object" && block !== null && block.type === "text")
		.map((block) => block.text)
		.join(" ");
}

function getMessageActivityTime(entry: SessionMessageEntry): number | undefined {
	const message = entry.message;
	if (!isMessageWithContent(message)) return undefined;
	if (message.role !== "user" && message.role !== "assistant") return undefined;

	const msgTimestamp = (message as { timestamp?: number }).timestamp;
	if (typeof msgTimestamp === "number") {
		return msgTimestamp;
	}

	const t = new Date(entry.timestamp).getTime();
	return Number.isNaN(t) ? undefined : t;
}

/** Yield physical lines split on "\n", matching loadEntriesFromFile(). */
async function* readSessionLinesFromHandle(
	file: FileHandle,
	startOffset = 0,
	endOffset?: number,
	signal?: AbortSignal,
): AsyncGenerator<Buffer> {
	const buffer = Buffer.allocUnsafe(SESSION_IO_BUFFER_SIZE);
	const pending: Buffer[] = [];
	let position = startOffset;
	while (endOffset === undefined || position < endOffset) {
		signal?.throwIfAborted();
		const toRead = endOffset === undefined ? buffer.length : Math.min(buffer.length, endOffset - position);
		if (toRead <= 0) break;
		const { bytesRead } = await file.read(buffer, 0, toRead, position);
		if (bytesRead === 0) {
			if (endOffset !== undefined && position < endOffset) {
				throw new SessionFileTruncatedError();
			}
			break;
		}
		position += bytesRead;
		const chunk = buffer.subarray(0, bytesRead);
		let lineStart = 0;
		let newlineIndex = chunk.indexOf(10);
		while (newlineIndex !== -1) {
			const tail = chunk.subarray(lineStart, newlineIndex);
			yield pending.length === 0 ? tail : Buffer.concat([...pending.splice(0), tail]);
			lineStart = newlineIndex + 1;
			newlineIndex = chunk.indexOf(10, lineStart);
		}
		if (lineStart < chunk.length) pending.push(Buffer.from(chunk.subarray(lineStart)));
	}
	if (pending.length > 0) yield Buffer.concat(pending);
}

async function* readSessionLines(filePath: string, signal?: AbortSignal): AsyncGenerator<Buffer> {
	const file = await open(filePath, "r");
	try {
		yield* readSessionLinesFromHandle(file, 0, undefined, signal);
	} finally {
		await file.close();
	}
}

async function readSessionHeaderFromHandle(
	file: FileHandle,
	maxBytes: number,
	signal?: AbortSignal,
): Promise<SessionHeader | null> {
	const scanLimit = Math.min(maxBytes, MAX_SESSION_HEADER_SCAN_BYTES);
	const buffer = Buffer.allocUnsafe(SESSION_HEADER_READ_BUFFER_SIZE);
	const pending: Buffer[] = [];
	let position = 0;

	while (position < scanLimit) {
		signal?.throwIfAborted();
		const readLength = Math.min(buffer.length, scanLimit - position);
		const { bytesRead } = await file.read(buffer, 0, readLength, position);
		if (bytesRead === 0) break;
		position += bytesRead;

		const chunk = buffer.subarray(0, bytesRead);
		let lineStart = 0;
		let newlineIndex = chunk.indexOf(10);
		while (newlineIndex !== -1) {
			const tail = chunk.subarray(lineStart, newlineIndex);
			const line =
				pending.length === 0 ? tail.toString("utf8") : Buffer.concat([...pending.splice(0), tail]).toString("utf8");
			const header = parseSessionHeaderCandidate(line);
			if (header !== undefined) return header;
			lineStart = newlineIndex + 1;
			newlineIndex = chunk.indexOf(10, lineStart);
		}
		if (lineStart < chunk.length) pending.push(Buffer.from(chunk.subarray(lineStart)));
	}

	if (pending.length > 0 && position < MAX_SESSION_HEADER_SCAN_BYTES) {
		const line = Buffer.concat(pending).toString("utf8");
		return parseSessionHeaderCandidate(line) ?? null;
	}
	return null;
}

/** Header conditions a listed session must meet. Rejected transcripts are not parsed past their headers. */
interface SessionHeaderFilter {
	resolvedCwd?: string;
	idPrefix?: string;
}

async function buildSessionInfo(
	filePath: string,
	signal?: AbortSignal,
	fileStats?: Stats,
	filter: SessionHeaderFilter = {},
): Promise<SessionInfo | null> {
	try {
		const stats = fileStats ?? (await stat(filePath));
		let header: SessionHeader | null = null;
		let messageCount = 0;
		let firstMessage = "";
		const allMessages: string[] = [];
		let name: string | undefined;
		let lastActivityTime: number | undefined;

		for await (const line of readSessionLines(filePath, signal)) {
			const entry = parseSessionEntryLine(line);
			if (!entry) continue;

			if (!header) {
				if (entry.type !== "session" || typeof (entry as { id?: unknown }).id !== "string") return null;
				header = entry;
				if (
					filter.resolvedCwd !== undefined &&
					!sessionCwdMatches(getSessionHeaderCwd(header), filter.resolvedCwd)
				) {
					return null;
				}
				if (filter.idPrefix !== undefined && !header.id.startsWith(filter.idPrefix)) return null;
				continue;
			}

			// Extract session name (use latest, including explicit clears)
			if (entry.type === "session_info") {
				name = entry.name?.trim() || undefined;
			}

			if (entry.type !== "message") continue;
			messageCount++;

			const activityTime = getMessageActivityTime(entry);
			if (typeof activityTime === "number") {
				lastActivityTime = Math.max(lastActivityTime ?? 0, activityTime);
			}

			const message = entry.message;
			if (!isMessageWithContent(message)) continue;
			if (message.role !== "user" && message.role !== "assistant") continue;

			const textContent = extractTextContent(message);
			if (!textContent) continue;

			allMessages.push(textContent);
			if (!firstMessage && message.role === "user") {
				firstMessage = textContent;
			}
		}
		signal?.throwIfAborted();

		if (!header) return null;

		const cwd = typeof header.cwd === "string" ? header.cwd : "";
		const parentSessionPath = header.parentSession;
		const headerTime = typeof header.timestamp === "string" ? new Date(header.timestamp).getTime() : NaN;
		const modified =
			typeof lastActivityTime === "number" && lastActivityTime > 0
				? new Date(lastActivityTime)
				: !Number.isNaN(headerTime)
					? new Date(headerTime)
					: stats.mtime;

		return {
			path: filePath,
			id: header.id,
			cwd,
			name,
			parentSessionPath,
			created: new Date(header.timestamp),
			modified,
			messageCount,
			firstMessage: firstMessage || "(no messages)",
			allMessagesText: allMessages.join(" "),
		};
	} catch {
		signal?.throwIfAborted();
		return null;
	}
}

interface SessionSummaryLoadResult {
	info: SessionInfo | null;
	indexEntry: SessionIndexEntry | undefined;
	dirty: boolean;
}

function matchesHeaderFilter(cwd: string, id: string, filter: SessionHeaderFilter): boolean {
	if (filter.resolvedCwd !== undefined && !sessionCwdMatches(cwd, filter.resolvedCwd)) {
		return false;
	}
	if (filter.idPrefix !== undefined && !id.startsWith(filter.idPrefix)) {
		return false;
	}
	return true;
}

async function tryIncrementalSessionSummary(
	filePath: string,
	cached: ValidSessionIndexEntry,
	filter: SessionHeaderFilter,
	signal?: AbortSignal,
): Promise<SessionSummaryLoadResult | null> {
	const file = await open(filePath, "r");
	try {
		signal?.throwIfAborted();
		const readStats = await file.stat();
		signal?.throwIfAborted();
		if (readStats.ino !== cached.ino || readStats.size <= cached.size) {
			return null;
		}

		const boundary = Buffer.allocUnsafe(1);
		const boundaryRead = await file.read(boundary, 0, 1, cached.size - 1);
		if (boundaryRead.bytesRead !== 1 || boundary[0] !== 10) {
			return null;
		}

		const header = await readSessionHeaderFromHandle(file, cached.size, signal);
		if (!header || header.id !== cached.id) {
			return null;
		}
		const headerCwd = typeof header.cwd === "string" ? header.cwd : "";
		if (headerCwd !== cached.cwd) {
			return null;
		}

		if (!matchesHeaderFilter(cached.cwd, cached.id, filter)) {
			return { info: null, indexEntry: cached, dirty: false };
		}

		let messageCount = cached.messageCount;
		let lastActivityTime = cached.lastActivityTime;
		let firstMessage = cached.firstMessage;
		let name = cached.name;

		for await (const line of readSessionLinesFromHandle(file, cached.size, readStats.size, signal)) {
			const entry = parseSessionEntryLine(line);
			if (!entry) continue;
			if (entry.type === "session") {
				return null;
			}
			if (entry.type === "session_info") {
				name = entry.name?.trim() || undefined;
			}
			if (entry.type !== "message") continue;
			messageCount++;

			const activityTime = getMessageActivityTime(entry);
			if (typeof activityTime === "number") {
				lastActivityTime = Math.max(lastActivityTime ?? 0, activityTime);
			}

			if (!firstMessage) {
				const message = entry.message;
				if (isMessageWithContent(message) && message.role === "user") {
					const textContent = extractTextContent(message);
					if (textContent) {
						firstMessage = truncateFirstMessagePreview(textContent);
					}
				}
			}
		}
		signal?.throwIfAborted();
		const postReadStats = await file.stat();
		const stable = indexStatMatches(readStats, postReadStats);

		const updated: ValidSessionIndexEntry = {
			valid: true,
			ino: readStats.ino,
			size: readStats.size,
			mtimeMs: readStats.mtimeMs,
			ctimeMs: readStats.ctimeMs,
			id: cached.id,
			cwd: cached.cwd,
			...(name !== undefined ? { name } : {}),
			...(cached.parentSessionPath !== undefined ? { parentSessionPath: cached.parentSessionPath } : {}),
			createdMs: cached.createdMs,
			...(lastActivityTime !== undefined ? { lastActivityTime } : {}),
			messageCount,
			firstMessage,
		};
		return {
			info: sessionInfoFromIndexEntry(filePath, updated),
			indexEntry: stable ? updated : cached,
			dirty: stable,
		};
	} catch (error) {
		signal?.throwIfAborted();
		if (error instanceof SessionFileTruncatedError) {
			return null;
		}
		throw error;
	} finally {
		await file.close();
	}
}

async function buildSessionSummary(
	filePath: string,
	cached: SessionIndexEntry | undefined,
	signal?: AbortSignal,
	fileStats?: Stats,
	filter: SessionHeaderFilter = {},
): Promise<SessionSummaryLoadResult> {
	try {
		signal?.throwIfAborted();
		const stats = fileStats ?? (cached ? await stat(filePath) : undefined);
		signal?.throwIfAborted();

		if (cached && stats && indexStatMatches(cached, stats)) {
			if (!cached.valid) {
				return { info: null, indexEntry: cached, dirty: false };
			}
			if (!matchesHeaderFilter(cached.cwd, cached.id, filter)) {
				return { info: null, indexEntry: cached, dirty: false };
			}
			return {
				info: sessionInfoFromIndexEntry(filePath, cached),
				indexEntry: cached,
				dirty: false,
			};
		}

		if (cached?.valid && cached.size > 0 && stats && stats.ino === cached.ino && stats.size > cached.size) {
			const incremental = await tryIncrementalSessionSummary(filePath, cached, filter, signal);
			if (incremental) return incremental;
		}

		const file = await open(filePath, "r");
		try {
			const readStats = await file.stat();
			signal?.throwIfAborted();

			let header: SessionHeader | null = null;
			let messageCount = 0;
			let firstMessage = "";
			let name: string | undefined;
			let lastActivityTime: number | undefined;

			for await (const line of readSessionLinesFromHandle(file, 0, readStats.size, signal)) {
				const entry = parseSessionEntryLine(line);
				if (!entry) continue;

				if (!header) {
					if (entry.type !== "session" || typeof (entry as { id?: unknown }).id !== "string") {
						const postInvalidStats = await file.stat();
						if (!indexStatMatches(readStats, postInvalidStats)) {
							return { info: null, indexEntry: undefined, dirty: cached !== undefined };
						}
						const invalidEntry: InvalidSessionIndexEntry = {
							valid: false,
							ino: readStats.ino,
							size: readStats.size,
							mtimeMs: readStats.mtimeMs,
							ctimeMs: readStats.ctimeMs,
						};
						return { info: null, indexEntry: invalidEntry, dirty: true };
					}
					header = entry;
					const headerCwd = typeof header.cwd === "string" ? header.cwd : "";
					if (!matchesHeaderFilter(headerCwd, header.id, filter)) {
						return { info: null, indexEntry: undefined, dirty: cached !== undefined };
					}
					continue;
				}

				if (entry.type === "session_info") {
					name = entry.name?.trim() || undefined;
				}

				if (entry.type !== "message") continue;
				messageCount++;

				const activityTime = getMessageActivityTime(entry);
				if (typeof activityTime === "number") {
					lastActivityTime = Math.max(lastActivityTime ?? 0, activityTime);
				}

				if (!firstMessage) {
					const message = entry.message;
					if (isMessageWithContent(message) && message.role === "user") {
						const textContent = extractTextContent(message);
						if (textContent) {
							firstMessage = truncateFirstMessagePreview(textContent);
						}
					}
				}
			}
			signal?.throwIfAborted();

			const postReadStats = await file.stat();
			const stable = indexStatMatches(readStats, postReadStats);

			if (!header) {
				if (!stable) {
					return { info: null, indexEntry: undefined, dirty: cached !== undefined };
				}
				const invalidEntry: InvalidSessionIndexEntry = {
					valid: false,
					ino: readStats.ino,
					size: readStats.size,
					mtimeMs: readStats.mtimeMs,
					ctimeMs: readStats.ctimeMs,
				};
				return { info: null, indexEntry: invalidEntry, dirty: true };
			}

			const cwd = typeof header.cwd === "string" ? header.cwd : "";
			const headerTime = typeof header.timestamp === "string" ? new Date(header.timestamp).getTime() : NaN;
			const createdMs = Number.isFinite(headerTime) ? headerTime : readStats.mtimeMs;
			const validEntry: ValidSessionIndexEntry = {
				valid: true,
				ino: readStats.ino,
				size: readStats.size,
				mtimeMs: readStats.mtimeMs,
				ctimeMs: readStats.ctimeMs,
				id: header.id,
				cwd,
				...(name !== undefined ? { name } : {}),
				...(header.parentSession !== undefined ? { parentSessionPath: header.parentSession } : {}),
				createdMs,
				...(lastActivityTime !== undefined ? { lastActivityTime } : {}),
				messageCount,
				firstMessage,
			};
			return {
				info: sessionInfoFromIndexEntry(filePath, validEntry),
				indexEntry: stable ? validEntry : undefined,
				dirty: stable || cached !== undefined,
			};
		} finally {
			await file.close();
		}
	} catch {
		signal?.throwIfAborted();
		return { info: null, indexEntry: undefined, dirty: cached !== undefined };
	}
}

/** File-wide activity, independent of the selected branch. Don't hydrate historical text on open. */
class SessionActivity {
	private messageCount = 0;
	private lastActivityTime?: number;
	private firstMessage = "";
	private scanned = 1;

	add(entry: SessionMessageEntry): void {
		if (!isValidSessionMessage(entry.message)) return;
		this.messageCount++;
		if (entry.message.role !== "user" && entry.message.role !== "assistant") return;
		const time = getMessageActivityTime(entry);
		if (time !== undefined) this.lastActivityTime = Math.max(this.lastActivityTime ?? 0, time);
	}

	summary(entries: FileEntry[], name: string | undefined, stats: Stats): ValidSessionIndexEntry | undefined {
		const header = entries[0];
		if (header?.type !== "session" || typeof (header as { id?: unknown }).id !== "string") return undefined;
		while (!this.firstMessage && this.scanned < entries.length) {
			const entry = entries[this.scanned]!;
			if (entry.type === "message" && isMessageWithContent(entry.message) && entry.message.role === "user") {
				this.firstMessage = truncateFirstMessagePreview(extractTextContent(entry.message));
			}
			this.scanned++;
		}
		const headerTime = typeof header.timestamp === "string" ? new Date(header.timestamp).getTime() : NaN;
		return {
			valid: true,
			ino: stats.ino,
			size: stats.size,
			mtimeMs: stats.mtimeMs,
			ctimeMs: stats.ctimeMs,
			id: header.id,
			cwd: typeof header.cwd === "string" ? header.cwd : "",
			name,
			parentSessionPath: header.parentSession,
			createdMs: Number.isFinite(headerTime) ? headerTime : stats.mtimeMs,
			lastActivityTime: this.lastActivityTime,
			messageCount: this.messageCount,
			firstMessage: this.firstMessage,
		};
	}
}

export type SessionListProgress = (
	loaded: number,
	total: number,
	/** Sessions loaded so far, sorted by activity. Present on periodic updates. */
	partialSessions?: readonly SessionInfo[],
) => void;

const MAX_CONCURRENT_SESSION_INFO_LOADS = 10;
const MAX_CONCURRENT_SESSION_DISCOVERY_LOADS = 64;
const CURRENT_SESSION_LIST_PUBLISH_INTERVAL = 10;
const ALL_SESSION_LIST_PUBLISH_INTERVAL = 100;

interface SessionFileCandidate {
	path: string;
	stats?: Stats;
}

async function mapWithConcurrency<T, R>(
	items: T[],
	limit: number,
	map: (item: T, index: number) => Promise<R>,
	signal?: AbortSignal,
): Promise<R[]> {
	const results = new Array<R>(items.length);
	let nextIndex = 0;
	const worker = async (): Promise<void> => {
		while (nextIndex < items.length) {
			signal?.throwIfAborted();
			const index = nextIndex++;
			results[index] = await map(items[index]!, index);
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
	return results;
}

function sortSessionInfos(sessions: SessionInfo[]): SessionInfo[] {
	return sessions.sort((a, b) => b.modified.getTime() - a.modified.getTime());
}

function buildSessionInfosWithConcurrency(
	files: SessionFileCandidate[],
	onLoaded: (info: SessionInfo | null, index: number) => void,
	signal?: AbortSignal,
	filter?: SessionHeaderFilter,
): Promise<(SessionInfo | null)[]> {
	return mapWithConcurrency(
		files,
		MAX_CONCURRENT_SESSION_INFO_LOADS,
		async (file, index) => {
			const info = await buildSessionInfo(file.path, signal, file.stats, filter);
			onLoaded(info, index);
			return info;
		},
		signal,
	);
}

async function listSessionsFromDir(
	dir: string,
	onProgress?: SessionListProgress,
	signal?: AbortSignal,
	filter?: SessionHeaderFilter,
): Promise<SessionInfo[]> {
	signal?.throwIfAborted();
	if (!existsSync(dir)) return [];

	try {
		const dirEntries = await readdir(dir);
		const files = dirEntries
			.filter((file) => file.endsWith(".jsonl"))
			.sort((a, b) => b.localeCompare(a))
			.map((file) => ({ path: join(dir, file) }));
		const total = files.length;
		const partialSessions: SessionInfo[] = [];
		let loaded = 0;
		const results = await buildSessionInfosWithConcurrency(
			files,
			(info) => {
				if (!onProgress) return;
				loaded++;
				if (info) partialSessions.push(info);
				const publishPartial =
					loaded === 1 || loaded % CURRENT_SESSION_LIST_PUBLISH_INTERVAL === 0 || loaded === files.length;
				onProgress(loaded, total, publishPartial ? sortSessionInfos([...partialSessions]) : undefined);
			},
			signal,
			filter,
		);
		signal?.throwIfAborted();
		return results.filter((info): info is SessionInfo => info !== null);
	} catch {
		signal?.throwIfAborted();
		return [];
	}
}

async function listSessionSummariesFromDir(
	dir: string,
	onProgress?: SessionListProgress,
	signal?: AbortSignal,
	filter?: SessionHeaderFilter,
): Promise<SessionInfo[]> {
	signal?.throwIfAborted();
	if (!existsSync(dir)) return [];

	try {
		const [dirEntries, loadedIndex] = await Promise.all([readdir(dir), readSessionIndex(dir)]);
		const fileNames = dirEntries.filter((file) => file.endsWith(".jsonl")).sort((a, b) => b.localeCompare(a));
		const currentFileSet = new Set(fileNames);
		let dirty = loadedIndex.dirty;
		for (const indexedFile of Object.keys(loadedIndex.entries)) {
			if (!currentFileSet.has(indexedFile)) {
				dirty = true;
				break;
			}
		}

		const total = fileNames.length;
		const partialSessions: SessionInfo[] = [];
		const nextEntries: Record<string, SessionIndexEntry> = {};
		let loaded = 0;
		const results = await mapWithConcurrency(
			fileNames,
			MAX_CONCURRENT_SESSION_INFO_LOADS,
			async (fileName) => {
				const filePath = join(dir, fileName);
				const cached = loadedIndex.entries[fileName];
				const result = await buildSessionSummary(filePath, cached, signal, undefined, filter);
				if (result.indexEntry !== undefined) {
					nextEntries[fileName] = result.indexEntry;
				}
				if (result.dirty) {
					dirty = true;
				}
				if (!onProgress) return result.info;
				loaded++;
				if (result.info) partialSessions.push(result.info);
				const publishPartial =
					loaded === 1 || loaded % CURRENT_SESSION_LIST_PUBLISH_INTERVAL === 0 || loaded === fileNames.length;
				onProgress(loaded, total, publishPartial ? sortSessionInfos([...partialSessions]) : undefined);
				return result.info;
			},
			signal,
		);
		signal?.throwIfAborted();

		if (dirty && (Object.keys(nextEntries).length > 0 || loadedIndex.hadFile)) {
			writeSessionIndex(dir, nextEntries);
		}
		return results.filter((info): info is SessionInfo => info !== null);
	} catch {
		signal?.throwIfAborted();
		return [];
	}
}

interface SessionListOptions {
	onProgress?: SessionListProgress;
	signal?: AbortSignal;
	/** List only sessions whose IDs start with this prefix; other transcripts are not parsed past their headers. */
	idPrefix?: string;
	agentDir?: string;
}

/** Shared by SessionManager.list() and session ID prefix lookups. */
export async function listProjectSessions(
	cwd: string,
	sessionDir: string | undefined,
	{ onProgress, signal, idPrefix, agentDir }: SessionListOptions = {},
): Promise<SessionInfo[]> {
	const defaultDir = getDefaultSessionDirPath(cwd, agentDir);
	const dir = sessionDir ? normalizePath(sessionDir) : defaultDir;
	const filterCwd = sessionDir !== undefined && !pathsEqual(dir, defaultDir);
	const sessions = await listSessionsFromDir(dir, onProgress, signal, {
		resolvedCwd: filterCwd ? resolvePath(cwd) : undefined,
		idPrefix,
	});
	return sortSessionInfos(sessions);
}

/**
 * Shared by SessionManager.listSummaries() and session ID prefix lookups.
 * Returned rows set `isSummary: true`, `allMessagesText: ""`, and a 512-code-point `firstMessage` preview.
 */
export async function listProjectSessionSummaries(
	cwd: string,
	sessionDir: string | undefined,
	{ onProgress, signal, idPrefix, agentDir }: SessionListOptions = {},
): Promise<SessionInfo[]> {
	const defaultDir = getDefaultSessionDirPath(cwd, agentDir);
	const dir = sessionDir ? normalizePath(sessionDir) : defaultDir;
	const filterCwd = sessionDir !== undefined && !pathsEqual(dir, defaultDir);
	const sessions = await listSessionSummariesFromDir(dir, onProgress, signal, {
		resolvedCwd: filterCwd ? resolvePath(cwd) : undefined,
		idPrefix,
	});
	return sortSessionInfos(sessions);
}

/** Shared by SessionManager.listAll() and session ID prefix lookups. */
export async function listAllSessions(
	sessionDir: string | undefined,
	{ onProgress, signal, idPrefix, agentDir }: SessionListOptions = {},
): Promise<SessionInfo[]> {
	signal?.throwIfAborted();
	const filter = { idPrefix };
	if (sessionDir) {
		return sortSessionInfos(await listSessionsFromDir(normalizePath(sessionDir), onProgress, signal, filter));
	}

	const sessionsDir = getSessionsDir(agentDir);

	try {
		if (!existsSync(sessionsDir)) return [];
		const entries = await readdir(sessionsDir, { withFileTypes: true });
		const dirs = entries
			.filter((entry) => entry.name !== "blobs" && (entry.isDirectory() || entry.isSymbolicLink()))
			.map((entry) => join(sessionsDir, entry.name));

		const dirFiles = await mapWithConcurrency(
			dirs,
			MAX_CONCURRENT_SESSION_DISCOVERY_LOADS,
			async (dir) => {
				try {
					return (await readdir(dir)).filter((file) => file.endsWith(".jsonl")).map((file) => join(dir, file));
				} catch {
					return [];
				}
			},
			signal,
		);
		const allFiles = dirFiles.flat();
		const candidates = await mapWithConcurrency(
			allFiles,
			MAX_CONCURRENT_SESSION_DISCOVERY_LOADS,
			async (path): Promise<SessionFileCandidate> => {
				try {
					return { path, stats: await stat(path) };
				} catch {
					return { path };
				}
			},
			signal,
		);
		candidates.sort(
			(a, b) =>
				(b.stats?.mtimeMs ?? Number.NEGATIVE_INFINITY) - (a.stats?.mtimeMs ?? Number.NEGATIVE_INFINITY) ||
				basename(b.path).localeCompare(basename(a.path)),
		);

		const totalFiles = candidates.length;
		let loaded = 0;
		let firstCandidateLoaded = false;
		const partialSessions: SessionInfo[] = [];
		const results = await buildSessionInfosWithConcurrency(
			candidates,
			(info, index) => {
				if (!onProgress) return;
				loaded++;
				if (index === 0) firstCandidateLoaded = true;
				if (info) partialSessions.push(info);
				const publishPartial =
					firstCandidateLoaded &&
					(index === 0 || loaded % ALL_SESSION_LIST_PUBLISH_INTERVAL === 0 || loaded === totalFiles);
				onProgress(loaded, totalFiles, publishPartial ? sortSessionInfos([...partialSessions]) : undefined);
			},
			signal,
			filter,
		);

		return sortSessionInfos(results.filter((info): info is SessionInfo => info !== null));
	} catch {
		signal?.throwIfAborted();
		return [];
	}
}

interface DirectoryIndexState {
	dir: string;
	existingEntries: Record<string, SessionIndexEntry>;
	nextEntries: Record<string, SessionIndexEntry>;
	dirty: boolean;
	hadFile: boolean;
}

interface SummaryFileCandidate extends SessionFileCandidate {
	dir: string;
	fileName: string;
}

/**
 * Shared by SessionManager.listAllSummaries() and global session ID prefix lookups.
 * Returned rows set `isSummary: true`, `allMessagesText: ""`, and a 512-code-point `firstMessage` preview.
 */
export async function listAllSessionSummaries(
	sessionDir: string | undefined,
	{ onProgress, signal, idPrefix, agentDir }: SessionListOptions = {},
): Promise<SessionInfo[]> {
	signal?.throwIfAborted();
	const filter = { idPrefix };
	if (sessionDir) {
		return sortSessionInfos(await listSessionSummariesFromDir(normalizePath(sessionDir), onProgress, signal, filter));
	}

	const sessionsDir = getSessionsDir(agentDir);

	try {
		if (!existsSync(sessionsDir)) return [];
		const entries = await readdir(sessionsDir, { withFileTypes: true });
		const dirs = entries
			.filter((entry) => entry.name !== "blobs" && (entry.isDirectory() || entry.isSymbolicLink()))
			.map((entry) => join(sessionsDir, entry.name));

		const dirStates = new Map<string, DirectoryIndexState>();
		const dirFiles = await mapWithConcurrency(
			dirs,
			MAX_CONCURRENT_SESSION_DISCOVERY_LOADS,
			async (dir) => {
				try {
					const [dirEntries, loadedIndex] = await Promise.all([readdir(dir), readSessionIndex(dir)]);
					const fileNames = dirEntries.filter((file) => file.endsWith(".jsonl"));
					const currentFileSet = new Set(fileNames);
					let dirty = loadedIndex.dirty;
					for (const indexedFile of Object.keys(loadedIndex.entries)) {
						if (!currentFileSet.has(indexedFile)) {
							dirty = true;
							break;
						}
					}
					dirStates.set(dir, {
						dir,
						existingEntries: loadedIndex.entries,
						nextEntries: {},
						dirty,
						hadFile: loadedIndex.hadFile,
					});
					return fileNames.map((fileName) => ({ path: join(dir, fileName), dir, fileName }));
				} catch {
					return [];
				}
			},
			signal,
		);
		const allFiles = dirFiles.flat();
		const candidates = await mapWithConcurrency(
			allFiles,
			MAX_CONCURRENT_SESSION_DISCOVERY_LOADS,
			async (item): Promise<SummaryFileCandidate> => {
				try {
					return { ...item, stats: await stat(item.path) };
				} catch {
					return item;
				}
			},
			signal,
		);
		candidates.sort(
			(a, b) =>
				(b.stats?.mtimeMs ?? Number.NEGATIVE_INFINITY) - (a.stats?.mtimeMs ?? Number.NEGATIVE_INFINITY) ||
				basename(b.path).localeCompare(basename(a.path)),
		);

		const totalFiles = candidates.length;
		let loaded = 0;
		let firstCandidateLoaded = false;
		const partialSessions: SessionInfo[] = [];
		const results = await mapWithConcurrency(
			candidates,
			MAX_CONCURRENT_SESSION_INFO_LOADS,
			async (candidate, index) => {
				const dirState = dirStates.get(candidate.dir);
				const cached = dirState?.existingEntries[candidate.fileName];
				const result = await buildSessionSummary(candidate.path, cached, signal, candidate.stats, filter);
				if (dirState) {
					if (result.indexEntry !== undefined) {
						dirState.nextEntries[candidate.fileName] = result.indexEntry;
					}
					if (result.dirty) {
						dirState.dirty = true;
					}
				}
				if (!onProgress) return result.info;
				loaded++;
				if (index === 0) firstCandidateLoaded = true;
				if (result.info) partialSessions.push(result.info);
				const publishPartial =
					firstCandidateLoaded &&
					(index === 0 || loaded % ALL_SESSION_LIST_PUBLISH_INTERVAL === 0 || loaded === totalFiles);
				onProgress(loaded, totalFiles, publishPartial ? sortSessionInfos([...partialSessions]) : undefined);
				return result.info;
			},
			signal,
		);
		signal?.throwIfAborted();

		for (const dirState of dirStates.values()) {
			if (dirState.dirty && (Object.keys(dirState.nextEntries).length > 0 || dirState.hadFile)) {
				writeSessionIndex(dirState.dir, dirState.nextEntries);
			}
		}

		return sortSessionInfos(results.filter((info): info is SessionInfo => info !== null));
	} catch {
		signal?.throwIfAborted();
		return [];
	}
}

/** Root-to-leaf ancestry for one leaf of one entry list. Appends extend it; other changes rebuild it on read. */
interface ActiveBranch {
	fileEntries: FileEntry[];
	leafId: string | null;
	path: SessionEntry[];
	contextEntries: SessionEntry[];
	settings: SessionContextSettings;
	projection?: WeakRef<ReadonlySessionProjection>;
}

const activeBranches = new WeakMap<ReadonlySessionManager, ActiveBranch>();

/** Internal append-only view. Navigation and journal rewrites replace its identity; never expose it to extensions. */
export function activeSessionBranch(manager: ReadonlySessionManager): { readonly path: readonly SessionEntry[] } {
	const cached = activeBranches.get(manager);
	if (cached) return cached;
	if (manager instanceof SessionManager) {
		return manager._getActiveBranchReadonly();
	}
	const snapshot = manager.getBranch({ images: "defer" });
	return activeBranches.get(manager) ?? { path: snapshot };
}

/** Internal read-only entry list for core accounting/rendering/attestation. Never mutate returned entries. */
export function readonlySessionEntries(manager: ReadonlySessionManager): readonly SessionEntry[] {
	if (manager instanceof SessionManager) {
		return manager._getReadonlyEntries();
	}
	return manager.getEntries({ images: "defer" });
}

/** Internal read-only header lookup for attestation. Never mutate the returned header. */
export function readonlySessionHeader(manager: SessionManager): SessionHeader | null {
	return manager._getReadonlyHeader();
}

/** Internal accounting only. Never pass this view into agent state, requests or extension hooks. */
export function projectionForAccounting(manager: SessionManager): ReadonlySessionProjection {
	const cached = activeBranches.get(manager)?.projection?.deref();
	if (cached) return cached;
	const projection = manager._buildSessionProjectionReadonly();
	const branch = activeBranches.get(manager);
	if (branch && !branch.contextEntries.some(hasUnresolvedJournalMedia)) {
		// Freeze projection-owned containers, not caller-owned journal entries or messages.
		for (const entry of projection.entries) {
			Object.freeze(entry.messages);
			Object.freeze(entry);
		}
		Object.freeze(projection.entries);
		Object.freeze(projection.messages);
		Object.freeze(projection.model);
		// Don't keep hydrated attachments alive after the consumer drops them.
		branch.projection = new WeakRef(Object.freeze(projection));
	}
	return projection;
}

/**
 * A new session's journal is deferred until it has a conversation. Once the session creates or opens the
 * file, it owns it, even if a write then fails: its first `writtenEntryCount` entries are on disk, and the
 * next write repairs anything a failed write left behind by rewriting the file from memory.
 */
type JournalState =
	| { status: "deferred" }
	| {
			status: "owned";
			writtenEntryCount: number;
			encoder: JournalEntryEncoder;
			checkSeparator?: boolean;
			lineDigests?: JournalLineDigests;
	  };

class JournalMediaConflictError extends Error {}

/**
 * Manages conversation sessions as append-only trees stored in JSONL files.
 *
 * Each session entry has an id and parentId forming a tree structure. The "leaf"
 * pointer tracks the current position. Appending creates a child of the current leaf.
 * Branching moves the leaf to an earlier entry, allowing new branches without
 * modifying history.
 *
 * Use buildSessionContext() to get the resolved message list for the LLM, which
 * handles compaction summaries and follows the path from root to current leaf.
 */
export class SessionManager {
	beforeMutation?: () => void;
	private sessionId: string = "";
	private sessionFile: string | undefined;
	private sessionDir: string;
	private customSessionDir: string | undefined;
	private cwd: string;
	private agentDir: string;
	private persist: boolean;
	private journal: JournalState = { status: "deferred" };
	private readonly exposedEntries = new WeakSet<FileEntry>();
	private journalBlobDir?: string;
	private appendHandle?: { fd: number; dev: bigint; ino: bigint; release: NodeJS.Immediate };
	private fileEntries: FileEntry[] = [];
	private byId: Map<string, SessionEntry> = new Map();
	private labelsById: Map<string, string> = new Map();
	private labelTimestampsById: Map<string, string> = new Map();
	private latestSessionInfo: SessionInfoEntry | undefined;
	private activity = new SessionActivity();
	private leafId: string | null = null;
	private expectedJournalIdentity:
		| { dev: bigint; ino: bigint; size: bigint; mtimeNs?: bigint; ctimeNs?: bigint }
		| undefined;

	/**
	 * @param customSessionDir Custom session directory, or undefined for the cwd's default directory.
	 *   The directory is created when the first session file is written.
	 */
	private constructor(
		cwd: string,
		customSessionDir: string | undefined,
		sessionFile: string | undefined,
		persist: boolean,
		newSessionOptions?: SessionManagerOptions,
		preloadedFileEntries?: FileEntry[],
		preloadedLineDigests?: JournalLineDigests,
	) {
		this.cwd = resolvePath(cwd);
		this.agentDir = resolvePath(newSessionOptions?.agentDir ?? getDefaultAgentDir());
		const defaultSessionDir = getDefaultSessionDirPath(this.cwd, this.agentDir);
		// The cwd's own default directory counts as default storage, as in list() and continueRecent().
		this.customSessionDir =
			customSessionDir && !pathsEqual(customSessionDir, defaultSessionDir)
				? normalizePath(customSessionDir)
				: undefined;
		this.sessionDir = persist ? (this.customSessionDir ?? defaultSessionDir) : "";
		this.persist = persist;

		if (sessionFile) {
			this._setSessionFile(sessionFile, preloadedFileEntries, preloadedLineDigests);
		} else if (preloadedFileEntries?.length) {
			this._loadEntries(preloadedFileEntries, newSessionOptions);
		} else {
			this.newSession(newSessionOptions);
		}
	}

	/** Switch to a different session file (used for resume and branching) */
	setSessionFile(sessionFile: string): void {
		this.beforeMutation?.();
		this._setSessionFile(sessionFile);
	}

	private _setSessionFile(
		sessionFile: string,
		preloadedFileEntries?: FileEntry[],
		preloadedLineDigests?: JournalLineDigests,
	): void {
		// Switch only after the file validates, so a rejected file never receives the current session's entries.
		const explicitPath = resolvePath(sessionFile);
		if (existsSync(explicitPath)) {
			const blobStore = resolveJournalBlobStore(explicitPath, this.agentDir, this.customSessionDir);
			const loaded = preloadedFileEntries
				? { entries: preloadedFileEntries, lineDigests: preloadedLineDigests }
				: readResolvedJournalEntriesWithDigests(explicitPath, "defer", blobStore);
			const { entries, lineDigests } = loaded;

			// If file was empty, initialize it with a valid session header. If it was
			// non-empty but did not parse as a pi session, fail without modifying it.
			if (entries.length === 0) {
				if (statSync(explicitPath).size > 0) {
					throw new Error(`Session file is not a valid ${APP_NAME} session: ${explicitPath}`);
				}
				this.newSession();
				this.sessionFile = explicitPath;
				this.journalBlobDir = blobStore.dir;
				this._rewriteFile();
				return;
			}

			this._closeAppendHandle();
			this.sessionFile = explicitPath;
			this.journalBlobDir = blobStore.dir;
			const migrated = this._loadEntries(entries);
			if (migrated) this._rewriteFile();
			else {
				this.journal = {
					status: "owned",
					writtenEntryCount: entries.length,
					encoder: new JournalEntryEncoder(entries),
					checkSeparator: true,
					lineDigests,
				};
			}
		} else {
			this.newSession();
			this.sessionFile = explicitPath; // preserve explicit path from --session flag
		}
	}

	newSession(options?: NewSessionOptions): string | undefined {
		this.beforeMutation?.();
		if (options?.id !== undefined) {
			assertValidSessionId(options.id);
		}
		this._closeAppendHandle();
		this.journalBlobDir = undefined;
		this.sessionId = options?.id ?? createSessionId();
		const timestamp = new Date().toISOString();
		const header: SessionHeader = {
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: this.sessionId,
			timestamp,
			cwd: this.cwd,
			parentSession: options?.parentSession,
		};
		activeBranches.delete(this);
		this.fileEntries = [header];
		this.byId.clear();
		this.labelsById.clear();
		this.labelTimestampsById.clear();
		this.latestSessionInfo = undefined;
		this.activity = new SessionActivity();
		this.leafId = null;
		this.journal = { status: "deferred" };

		if (this.persist) {
			const fileTimestamp = timestamp.replace(/[:.]/g, "-");
			this.sessionFile = join(this.getSessionDir(), `${fileTimestamp}_${this.sessionId}.jsonl`);
		}
		return this.sessionFile;
	}

	private _loadEntries(entries: FileEntry[], options?: NewSessionOptions): boolean {
		let migrated = false;
		const header = entries.find((e) => e.type === "session") as SessionHeader | undefined;

		if (header) {
			this.fileEntries = entries;
			this.sessionId = header.id;

			migrated = migrateToCurrentVersion(this.fileEntries);
		} else {
			this.newSession(options);
			this.fileEntries = this.fileEntries.concat(entries);
		}

		this._buildIndex();
		return migrated;
	}

	private _buildIndex(): void {
		activeBranches.delete(this);
		this.byId.clear();
		this.labelsById.clear();
		this.labelTimestampsById.clear();
		this.latestSessionInfo = undefined;
		this.activity = new SessionActivity();
		this.leafId = null;
		for (const entry of this.fileEntries) {
			if (entry.type !== "session") this._indexEntry(entry);
		}
	}

	private _indexEntry(entry: SessionEntry): void {
		this.byId.set(entry.id, entry);
		this.leafId = entry.id;
		if (entry.type === "message" && isValidSessionMessage(entry.message)) this.activity.add(entry);
		if (entry.type === "session_info") this.latestSessionInfo = entry;
		if (entry.type === "label") {
			if (entry.label) {
				this.labelsById.set(entry.targetId, entry.label);
				this.labelTimestampsById.set(entry.targetId, entry.timestamp);
			} else {
				this.labelsById.delete(entry.targetId);
				this.labelTimestampsById.delete(entry.targetId);
			}
		}
	}

	private _rewriteFile(): void {
		if (!this.persist || !this.sessionFile) return;
		this._closeAppendHandle();
		mkdirSync(dirname(this.sessionFile), { recursive: true });
		// Replacing our own journal invalidates offsets into its old inode.
		let written: { entries: FileEntry[]; lineDigests: JournalLineDigests } = {
			entries: [],
			lineDigests: { dev: 0n, ino: 0n, blobStoreDir: "", lines: [], byEntry: new WeakMap() },
		};
		const path = this.sessionFile;
		const encoder = new JournalEntryEncoder();
		atomicWriteFileSync(path, (fd) => {
			try {
				written = this._writeEntriesToFd(fd, path, encoder);
			} catch (error) {
				// The replacement fd is already open. Only inline media still needs the old journal.
				const io = error as NodeJS.ErrnoException;
				if (io?.code !== "ENOENT" || io.path !== path) throw error;
				throw new JournalMediaConflictError(
					`Cannot rebuild deleted session journal: inline media is missing. Restore ${path} and reopen the session.`,
					{ cause: error },
				);
			}
		});
		const leaf = this.leafId;
		this.fileEntries = written.entries;
		this._buildIndex();
		this.leafId = leaf;
		this.journal = {
			status: "owned",
			writtenEntryCount: written.entries.length,
			encoder,
			lineDigests: written.lineDigests,
		};
	}

	private _journalBlobStore(path: string): Journal["blobStore"] {
		// Hard links can share an inode but have different stores. All blob references
		// in one journal must remain readable from the directory it was opened with.
		const store = resolveJournalBlobStore(path, this.agentDir, this.customSessionDir);
		if (this.journalBlobDir !== undefined && !pathsEqual(this.journalBlobDir, store.dir)) {
			throw new JournalMediaConflictError(
				`Session media store changed for ${path}. Restore the original path or copy the journal and its media together, then reopen the session.`,
			);
		}
		this.journalBlobDir = store.dir;
		return store;
	}

	private _writeEntriesToFd(
		fd: number,
		path: string,
		encoder: JournalEntryEncoder,
	): { entries: FileEntry[]; lineDigests: JournalLineDigests } {
		const { dev, ino } = fstatSync(fd, { bigint: true });
		let journal: Journal | undefined = this.journalBlobDir
			? { path, dev, ino, blobStore: this._journalBlobStore(path) }
			: undefined;
		const blobStoreDir =
			journal?.blobStore.dir ?? resolveJournalBlobStore(path, this.agentDir, this.customSessionDir).dir;
		const entries: FileEntry[] = [];
		const lines: JournalLineDigest[] = [];
		const byEntry = new WeakMap<FileEntry, JournalLineDigest>();
		const chunks: Buffer[] = [];
		let buffered = 0;
		const flush = () => {
			if (!buffered) return;
			writeFileSync(fd, chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, buffered));
			chunks.length = 0;
			buffered = 0;
		};
		let offset = 0;
		for (const stored of this.fileEntries) {
			const media = hasJournalMedia(stored);
			if (media)
				journal ??= {
					path,
					dev,
					ino,
					blobStore: this._journalBlobStore(path),
				};
			const entry = media ? prepareJournalEntry(stored, journal!.blobStore.dir) : stored;
			const bytes = Buffer.from(`${encoder.serialize(entry)}\n`);
			if (buffered + bytes.length > SESSION_IO_BUFFER_SIZE) flush();
			chunks.push(bytes);
			buffered += bytes.length;
			const finalEntry =
				media && entry.type !== "session" ? deferJournalImages(entry, bytes, offset, journal!) : entry;
			entries.push(finalEntry);
			const lineBytes = bytes.subarray(0, bytes.length - 1);
			const digest: JournalLineDigest = {
				offset,
				byteLength: lineBytes.length,
				crc32: crc32(lineBytes),
				id: finalEntry.id,
				entry: finalEntry,
				needsContentVerify:
					this.exposedEntries.has(finalEntry) || (finalEntry === stored && entryHasMutablePayload(finalEntry)),
				wasDeferredHistory: hasDeferredJournalHistory(finalEntry),
			};
			lines.push(digest);
			byEntry.set(finalEntry, digest);
			offset += bytes.length;
		}
		flush();
		return { entries, lineDigests: { dev, ino, blobStoreDir, lines, byEntry } };
	}

	isPersisted(): boolean {
		return this.persist;
	}

	getCwd(): string {
		return this.cwd;
	}

	getAgentDir(): string {
		return this.agentDir;
	}

	/** Directory where /new, /fork and /clone create session files: the custom directory or the cwd's default. */
	getSessionDir(): string {
		return this.sessionDir;
	}

	/** The custom session directory (--session-dir, env or setting), or undefined when using the cwd's default. */
	getCustomSessionDir(): string | undefined {
		return this.customSessionDir;
	}

	/** True when sessions use the cwd's default directory rather than a custom session directory. */
	usesDefaultSessionDir(): boolean {
		return this.customSessionDir === undefined;
	}

	getSessionId(): string {
		return this.sessionId;
	}

	/** The session id sent to providers: a fork's `cacheSessionId`, otherwise the session's own id. */
	getCacheSessionId(): string {
		return this.getHeader()?.cacheSessionId ?? this.sessionId;
	}

	getSessionFile(): string | undefined {
		return this.sessionFile;
	}

	/**
	 * A new session file is created only once the session contains a user or assistant message.
	 * Setup entries alone (model, thinking level, system prompt) stay in memory so opening and
	 * closing pi without chatting leaves no file behind. Starting at the user message (not the
	 * first assistant reply) keeps the prompt on disk if the first turn never completes (#10000).
	 */
	private _hasConversation(): boolean {
		return this.fileEntries.some(
			(e) =>
				e.type === "message" &&
				isValidSessionMessage(e.message) &&
				(e.message.role === "user" || e.message.role === "assistant"),
		);
	}

	private _applyDeferredEntries(entries: FileEntry[]): void {
		let changed = false;
		for (let i = 0; i < entries.length; i++) {
			const deferred = entries[i]!;
			if (deferred !== this.fileEntries[i]) {
				this.fileEntries[i] = deferred;
				if (deferred.type !== "session") this.byId.set(deferred.id, deferred);
				changed = true;
			}
		}
		if (changed) activeBranches.delete(this);
	}

	_persist(entry: SessionEntry): void {
		if (!this.persist || !this.sessionFile) return;

		if (this.journal.status === "deferred") {
			if (!this._hasConversation()) return;
			mkdirSync(dirname(this.sessionFile), { recursive: true });
			const path = this.sessionFile;
			let written: { entries: FileEntry[]; lineDigests: JournalLineDigests };
			const encoder = new JournalEntryEncoder();
			const fd = openSync(path, "wx", 0o600);
			// Creating the file made it this session's journal: a failed write below is repaired, not created again.
			this.journal = { status: "owned", writtenEntryCount: 0, encoder };
			try {
				written = this._writeEntriesToFd(fd, path, encoder);
			} finally {
				closeSync(fd);
			}
			this._applyDeferredEntries(written.entries);
			this.journal = {
				status: "owned",
				writtenEntryCount: this.fileEntries.length,
				encoder,
				lineDigests: written.lineDigests,
			};
		} else {
			this._writeUnwritten(this.sessionFile, this.journal, entry);
		}
	}

	private _closeAppendHandle(): void {
		const handle = this.appendHandle;
		if (!handle) return;
		this.appendHandle = undefined;
		clearImmediate(handle.release);
		closeSync(handle.fd);
	}

	private _openAppendHandle(path: string, checkSeparator: boolean) {
		const handle = this.appendHandle;
		if (handle) {
			try {
				// Honor chmod, then check that the writable path still names our descriptor.
				accessSync(path, constants.W_OK);
				const stats = statSync(path, { bigint: true });
				if (stats.dev === handle.dev && stats.ino === handle.ino) return { fd: handle.fd, stats };
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
			this._closeAppendHandle();
		}
		// Do not implicitly create an empty file: an append alone would omit the header and ancestry.
		let fd: number;
		try {
			fd = openSync(path, constants.O_APPEND | (checkSeparator ? constants.O_RDWR : constants.O_WRONLY));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
			throw error;
		}
		try {
			const stats = fstatSync(fd, { bigint: true });
			// Managers have no required close call. Share a descriptor within a burst of
			// appends, then release it even if the SDK caller drops the manager.
			const release = setImmediate(() => this._closeAppendHandle()).unref();
			this.appendHandle = { fd, dev: stats.dev, ino: stats.ino, release };
			return { fd, stats };
		} catch (error) {
			closeSync(fd);
			throw error;
		}
	}

	/** Write every accepted entry the journal lacks, so later entries never reference a missing parent. */
	private _writeUnwritten(
		sessionFile: string,
		journal: Extract<JournalState, { status: "owned" }>,
		appended?: SessionEntry,
	): void {
		const { writtenEntryCount, checkSeparator, encoder } = journal;
		if (writtenEntryCount === this.fileEntries.length) return;
		if (!appended || this.fileEntries[writtenEntryCount] !== appended) {
			// A failed write may have left nothing, complete records or a partial line; memory is authoritative.
			this._rewriteFile();
			return;
		}
		try {
			const media = hasJournalMedia(appended);
			const store = media || this.journalBlobDir ? this._journalBlobStore(sessionFile) : undefined;
			const blobStore = media ? store : undefined;
			const stored = blobStore ? prepareJournalEntry(appended, blobStore.dir) : appended;
			const handle = this._openAppendHandle(sessionFile, !!checkSeparator);
			if (!handle) {
				this._rewriteFile();
				return;
			}
			const line = `${encoder.serialize(stored)}\n`;
			const { fd, stats } = handle;
			const offset = Number(stats.size);
			let needsSeparator = false;
			if (checkSeparator && offset > 0) {
				const last = Buffer.allocUnsafe(1);
				needsSeparator = readSync(fd, last, 0, 1, offset - 1) === 1 && last[0] !== 10;
			}
			const payloadBytes = Buffer.from(needsSeparator ? `\n${line}` : line);
			const lineWithNewline = needsSeparator ? payloadBytes.subarray(1) : payloadBytes;
			writeFileSync(fd, payloadBytes);
			let finalEntry: SessionEntry = appended;
			if (blobStore) {
				const deferred = deferJournalImages(stored, lineWithNewline, offset + Number(needsSeparator), {
					path: sessionFile,
					dev: stats.dev,
					ino: stats.ino,
					blobStore,
				});
				if (deferred !== appended) {
					this.fileEntries[writtenEntryCount] = deferred;
					this.byId.set(deferred.id, deferred);
					activeBranches.delete(this);
					finalEntry = deferred;
				}
			}
			if (journal.lineDigests) {
				if (
					stats.dev !== journal.lineDigests.dev ||
					stats.ino !== journal.lineDigests.ino ||
					journal.lineDigests.lines.length !== writtenEntryCount
				) {
					journal.lineDigests = undefined;
				} else {
					const lineBytes = lineWithNewline.subarray(0, lineWithNewline.length - 1);
					const digest: JournalLineDigest = {
						offset: offset + Number(needsSeparator),
						byteLength: lineBytes.length,
						crc32: crc32(lineBytes),
						id: finalEntry.id,
						entry: finalEntry,
						needsContentVerify:
							this.exposedEntries.has(finalEntry) ||
							(finalEntry === appended && entryHasMutablePayload(finalEntry)),
						wasDeferredHistory: false,
					};
					journal.lineDigests.lines.push(digest);
					journal.lineDigests.byEntry.set(finalEntry, digest);
				}
			}
			journal.writtenEntryCount = this.fileEntries.length;
			journal.checkSeparator = false;
		} catch (error) {
			journal.lineDigests = undefined;
			this._closeAppendHandle();
			throw error;
		}
	}

	private _appendEntry(entry: SessionEntry): void {
		this.beforeMutation?.();
		const previousLeafId = this.leafId;
		const previousLatestSessionInfo = this.latestSessionInfo;
		this.fileEntries.push(entry);
		if (entry.type === "message") this.activity.add(entry);
		this.byId.set(entry.id, entry);
		this.leafId = entry.id;
		if (entry.type === "session_info") this.latestSessionInfo = entry;
		const branch = activeBranches.get(this);
		if (branch?.fileEntries === this.fileEntries && branch.leafId === entry.parentId) {
			branch.projection = undefined;
			branch.leafId = entry.id;
			branch.path.push(entry);
			if (entry.type === "compaction") Object.assign(branch, buildBranchContext(branch.path));
			else {
				applySessionContextSettings(branch.settings, entry);
				branch.contextEntries.push(entry);
			}
		}
		try {
			this._persist(entry);
		} catch (error) {
			// Reject missing media, a store switch or an exclusive creation conflict without accepting the new entry.
			// Post-creation write failures (#257) remain in memory so the next write can recover them.
			if (
				error instanceof JournalMediaConflictError ||
				(this.journal.status === "deferred" &&
					error instanceof Error &&
					(error as NodeJS.ErrnoException).code === "EEXIST")
			) {
				this.fileEntries.pop();
				this.byId.delete(entry.id);
				this.leafId = previousLeafId;
				this.latestSessionInfo = previousLatestSessionInfo;
				activeBranches.delete(this);
				this.activity = new SessionActivity();
				for (const stored of this.fileEntries) {
					if (stored.type === "message") this.activity.add(stored);
				}
			}
			throw error;
		}
	}

	/** Append a message as child of current leaf, then advance leaf. Returns entry id.
	 * Does not allow writing CompactionSummaryMessage and BranchSummaryMessage directly.
	 * Reason: we want these to be top-level entries in the session, not message session entries,
	 * so it is easier to find them.
	 * These need to be appended via appendCompaction() and appendBranchSummary() methods.
	 */
	appendMessage(message: Message | CustomMessage | BashExecutionMessage, hidden?: ReadonlySet<string>): string {
		const previous = hidden ? this._getActiveBranch().settings.hiddenToolDeclarations : undefined;
		const visibilityChange =
			hidden && (!previous || previous.length !== hidden.size || previous.some((name) => !hidden.has(name)))
				? [...hidden]
				: undefined;
		const entry: SessionMessageEntry = {
			type: "message",
			id: generateId(this.byId),
			parentId: this.leafId,
			timestamp: new Date().toISOString(),
			message,
			...(visibilityChange ? { hiddenToolDeclarations: visibilityChange } : {}),
		};
		this._appendEntry(entry);
		return entry.id;
	}

	getPersistent(): boolean {
		return this._getActiveBranch().settings.persistent;
	}

	appendPersistentChange(enabled: boolean): string {
		return this.appendCustomEntry("pi.persistent", enabled);
	}

	/** Keep a queued renewal on the selected path, including across working-session restores. */
	queuePersistentRenewal(model: Model<Api>): void {
		this.appendCustomEntry("pi.persistent-renewal", renewalTarget(model));
	}

	pendingPersistentRenewalId(model: Model<Api>): string | undefined {
		const pending = this._getActiveBranch().settings.persistentRenewal;
		return pending?.target === renewalTarget(model) ? pending.entryId : undefined;
	}

	consumePersistentRenewal(model: Model<Api>, expectedEntryId?: string): boolean {
		const pending = this.pendingPersistentRenewalId(model);
		if (pending === undefined || (expectedEntryId !== undefined && pending !== expectedEntryId)) return false;
		this.appendCustomEntry("pi.persistent-renewal", null);
		return true;
	}

	/** Append a thinking level change as child of current leaf, then advance leaf. Returns entry id. */
	appendThinkingLevelChange(thinkingLevel: string): string {
		const entry: ThinkingLevelChangeEntry = {
			type: "thinking_level_change",
			id: generateId(this.byId),
			parentId: this.leafId,
			timestamp: new Date().toISOString(),
			thinkingLevel,
		};
		this._appendEntry(entry);
		return entry.id;
	}

	/** Append a model change as child of current leaf, then advance leaf. Returns entry id. */
	appendModelChange(provider: string, modelId: string): string {
		const entry: ModelChangeEntry = {
			type: "model_change",
			id: generateId(this.byId),
			parentId: this.leafId,
			timestamp: new Date().toISOString(),
			provider,
			modelId,
		};
		this._appendEntry(entry);
		return entry.id;
	}

	/** Append model-attributed usage that does not participate in LLM context. Returns the appended entry. */
	appendUsage(
		kind: string,
		provider: string,
		model: string,
		usage: Usage,
		note?: string,
		metadata?: Pick<
			UsageEntry,
			"cacheIdentity" | "cacheWarmMissed" | "durationMs" | "thinkingLevel" | "providerThinkingLevel"
		>,
	): UsageEntry {
		const entry: UsageEntry = {
			type: "usage",
			id: generateId(this.byId),
			parentId: this.leafId,
			timestamp: new Date().toISOString(),
			kind,
			provider,
			model,
			usage,
			...(note ? { note } : {}),
			cacheIdentity: metadata?.cacheIdentity,
			cacheWarmMissed: metadata?.cacheWarmMissed,
			durationMs: metadata?.durationMs,
			thinkingLevel: metadata?.thinkingLevel,
			providerThinkingLevel: metadata?.providerThinkingLevel,
		};
		this._appendEntry(entry);
		return entry;
	}

	/** Append a compaction summary as child of current leaf, then advance leaf. Returns entry id. */
	appendCompaction<T = unknown>(
		summary: string,
		firstKeptEntryId: string | null,
		tokensBefore: number,
		details?: T,
		fromHook?: boolean,
		usage?: Usage,
		providerSummary?: CompactionProviderSummary,
		prunedToolNames?: ReadonlySet<string>,
	): string {
		const timestamp = new Date().toISOString();
		const projection = projectionForAccounting(this);
		const id = generateId(this.byId);
		const entry: CompactionEntry<T> = {
			type: "compaction",
			id,
			parentId: this.leafId,
			timestamp,
			summary,
			firstKeptEntryId: firstKeptEntryId ?? id,
			tokensBefore,
			details,
			usage,
			fromHook,
			...(providerSummary?.block
				? getSummaryBlockSystemState(
						projection,
						firstKeptEntryId,
						providerSummary,
						new Date(timestamp).getTime(),
						prunedToolNames,
					)
				: {
						...getCompactionSystemState(projection.messages, new Date(timestamp).getTime(), prunedToolNames),
						...(providerSummary ? { providerSummary } : {}),
					}),
		};
		// A retained tail belongs to the original hosted window, even if the first kept
		// item is a user message. A retain-none reset deliberately starts a new window.
		if (compactionRetainsConversation(projection.entries, firstKeptEntryId)) {
			const windows = [...(getInitialSystemMessage(projection.messages)?.hostedPersistentModels ?? [])];
			for (const message of projection.messages) {
				if (message.role !== "assistant" || !isHostedPersistentReply(message)) continue;
				const { provider, api, model } = message;
				if (!windows.some((w) => w.provider === provider && w.api === api && w.model === model))
					windows.push({ provider, api, model });
			}
			if (windows.length) {
				entry.systemMessage ??= { role: "system", content: "", timestamp: Date.parse(timestamp) };
				entry.systemMessage.hostedPersistentModels = windows;
			}
		}
		this._appendEntry(entry);
		return entry.id;
	}

	/** Append a custom entry (for extensions) as child of current leaf, then advance leaf. Returns entry id. */
	appendCustomEntry(customType: string, data?: unknown): string {
		const entry: CustomEntry = {
			type: "custom",
			customType,
			data,
			id: generateId(this.byId),
			parentId: this.leafId,
			timestamp: new Date().toISOString(),
		};
		this._appendEntry(entry);
		return entry.id;
	}

	/** Append a session info entry (e.g., display name). Returns entry id. */
	appendSessionInfo(name: string): string {
		const sanitizedName = name.replace(/[\r\n]+/g, " ").trim();
		const entry: SessionInfoEntry = {
			type: "session_info",
			id: generateId(this.byId),
			parentId: this.leafId,
			timestamp: new Date().toISOString(),
			name: sanitizedName,
		};
		this._appendEntry(entry);
		this._updateSessionIndexOnRename();
		return entry.id;
	}

	private _updateSessionIndexOnRename(): void {
		if (
			!this.persist ||
			!this.sessionFile ||
			this.journal.status !== "owned" ||
			this.journal.writtenEntryCount !== this.fileEntries.length
		) {
			return;
		}
		try {
			const stats = statSync(this.sessionFile);
			const indexEntry = this.activity.summary(this.fileEntries, this.getSessionName(), stats);
			if (!indexEntry) return;
			const dir = dirname(this.sessionFile);
			const existing = readSessionIndexSync(dir);
			// Rename also prunes deleted journals, but never rebuilds their summaries.
			const currentFiles = new Set(readdirSync(dir));
			for (const fileName of Object.keys(existing)) {
				if (!currentFiles.has(fileName)) delete existing[fileName];
			}
			existing[basename(this.sessionFile)] = indexEntry;
			writeSessionIndex(dir, existing);
		} catch {
			// Best-effort index maintenance; read paths reconcile lazily.
		}
	}

	/** Get the current session name from the latest session_info entry, if any. */
	getSessionName(): string | undefined {
		return this.latestSessionInfo?.name?.trim() || undefined;
	}

	/**
	 * Append a custom message entry (for extensions) that participates in LLM context.
	 * @param customType Extension identifier for filtering on reload
	 * @param content Message content (string or InputContent array)
	 * @param display Whether to show in TUI (true = styled display, false = hidden)
	 * @param details Optional extension-specific metadata (not sent to LLM)
	 * @param origin Sender attribution for model context
	 * @returns Entry id
	 */
	appendCustomMessageEntry<T = unknown>(
		customType: string,
		content: string | InputContent[],
		display: boolean,
		details?: T,
		origin?: MessageOrigin,
	): string {
		const entry: CustomMessageEntry<T> = {
			type: "custom_message",
			customType,
			content,
			display,
			details,
			...(origin ? { origin } : {}),
			id: generateId(this.byId),
			parentId: this.leafId,
			timestamp: new Date().toISOString(),
		};
		this._appendEntry(entry);
		return entry.id;
	}

	/** Append a branch-local edit to an earlier model-visible entry. */
	appendContextEdit(targetId: string, replacement: ContextEditEntry["replacement"]): string {
		if (
			replacement !== null &&
			(typeof replacement !== "object" ||
				!("content" in replacement) ||
				(typeof replacement.content !== "string" && !Array.isArray(replacement.content)))
		) {
			throw new Error("Context edit replacement must be null or contain string/array content");
		}
		const target = this.byId.get(targetId);
		if (!target) throw new Error(`Entry ${targetId} not found`);
		if (!this._getActiveBranch().path.some((entry) => entry.id === targetId)) {
			throw new Error(`Entry ${targetId} is not on the active branch`);
		}
		const editable =
			target.type === "custom_message" ||
			(target.type === "message" &&
				isValidSessionMessage(target.message) &&
				(target.message.role === "user" ||
					target.message.role === "assistant" ||
					target.message.role === "toolResult"));
		if (!editable) throw new Error(`Entry ${targetId} does not contribute editable model content`);
		const targetRole = target.type === "message" ? target.message.role : "custom";
		const normalizedReplacement =
			replacement !== null &&
			(targetRole === "assistant" || targetRole === "toolResult") &&
			typeof replacement.content === "string"
				? { content: [{ type: "text" as const, text: replacement.content }] }
				: replacement;
		const entry: ContextEditEntry = {
			type: "context_edit",
			id: generateId(this.byId),
			parentId: this.leafId,
			timestamp: new Date().toISOString(),
			targetId,
			replacement: normalizedReplacement,
		};
		this._appendEntry(entry);
		return entry.id;
	}

	// =========================================================================
	// Tree Traversal
	// =========================================================================

	/** @internal Record a live entry handed to extension code. */
	markEntryExposed(entry: FileEntry | undefined): void {
		if (!entry) return;
		this.exposedEntries.add(entry);
		const digest = this.getJournalLineDigests()?.byEntry.get(entry);
		if (digest) digest.needsContentVerify = true;
	}

	private _markEntriesExposed(entries: readonly FileEntry[]): void {
		for (const entry of entries) {
			this.markEntryExposed(entry);
		}
	}

	/** @internal Per-line disk digests recorded while opening, hydrating, or writing this journal. */
	getJournalLineDigests(): JournalLineDigests | undefined {
		return this.journal.status === "owned" ? this.journal.lineDigests : undefined;
	}

	/** @internal */
	_getActiveBranchReadonly(): ActiveBranch {
		return this._getActiveBranch();
	}

	/** @internal */
	_getReadonlyEntries(): SessionEntry[] {
		return this.fileEntries.filter((e): e is SessionEntry => e.type !== "session");
	}

	/** @internal */
	_getReadonlyHeader(): SessionHeader | null {
		const h = this.fileEntries.find((e) => e.type === "session");
		return h ? (h as SessionHeader) : null;
	}

	/** @internal */
	_buildSessionProjectionReadonly(): SessionProjection {
		const { contextEntries, settings } = this._getActiveBranch();
		return projectContextEntries(materializeJournalEntries(contextEntries), settings);
	}

	getLeafId(): string | null {
		return this.leafId;
	}

	getLeafEntry(): SessionEntry | undefined {
		return this.leafId ? this.getEntry(this.leafId) : undefined;
	}

	getEntry(id: string, options?: { images: "defer" }): SessionEntry | undefined {
		const entry = this.byId.get(id);
		if (!entry) return undefined;
		this.markEntryExposed(entry);
		return !options ? materializeJournalEntry(entry) : entry;
	}

	/**
	 * Get all direct children of an entry.
	 */
	getChildren(parentId: string): SessionEntry[] {
		const children: SessionEntry[] = [];
		for (const entry of this.byId.values()) {
			if (entry.parentId === parentId) {
				children.push(entry);
			}
		}
		this._markEntriesExposed(children);
		return materializeJournalEntries(children);
	}

	/**
	 * Get the label for an entry, if any.
	 */
	getLabel(id: string): string | undefined {
		return this.labelsById.get(id);
	}

	/**
	 * Set or clear a label on an entry.
	 * Labels are user-defined markers for bookmarking/navigation.
	 * Pass undefined or empty string to clear the label.
	 */
	appendLabelChange(targetId: string, label: string | undefined): string {
		if (!this.byId.has(targetId)) {
			throw new Error(`Entry ${targetId} not found`);
		}
		const entry: LabelEntry = {
			type: "label",
			id: generateId(this.byId),
			parentId: this.leafId,
			timestamp: new Date().toISOString(),
			targetId,
			label,
		};
		this._appendEntry(entry);
		if (label) {
			this.labelsById.set(targetId, label);
			this.labelTimestampsById.set(targetId, entry.timestamp);
		} else {
			this.labelsById.delete(targetId);
			this.labelTimestampsById.delete(targetId);
		}
		return entry.id;
	}

	/**
	 * Walk from entry to root, returning all entries in path order.
	 * Includes all entry types. Metadata scans can defer disk-backed image and audio strings.
	 * Use buildSessionContext() to get the resolved messages for the LLM.
	 */
	getBranch(fromId?: string, options?: { images: "defer" }): SessionEntry[];
	getBranch(options?: { images: "defer" }): SessionEntry[];
	getBranch(fromIdOrOptions?: string | { images: "defer" }, options?: { images: "defer" }): SessionEntry[] {
		const defer =
			(fromIdOrOptions !== null && typeof fromIdOrOptions === "object" && fromIdOrOptions.images === "defer") ||
			options?.images === "defer";
		const fromId = typeof fromIdOrOptions === "string" ? fromIdOrOptions : undefined;
		if (fromId === undefined || fromId === this.leafId) {
			const path = this._getActiveBranch().path;
			this._markEntriesExposed(path);
			return defer ? path.slice() : materializeJournalEntries(path);
		}
		const path = pathFromLeaf(this.byId, this.byId.get(fromId));
		this._markEntriesExposed(path);
		return defer ? path : materializeJournalEntries(path);
	}

	/**
	 * Return a branch path with raw `LabelEntry` nodes stripped, remaining entries re-chained
	 * from root, compaction `firstKeptEntryId` boundaries remapped past stripped labels, and
	 * resolved current labels appended at the leaf.
	 */
	getNormalizedBranch(fromId?: string): SessionEntry[] {
		return this._normalizeBranchEntries(this.getBranch(fromId));
	}

	private _normalizeBranchEntries(path: readonly SessionEntry[]): SessionEntry[] {
		// Because labels are real tree entries, later entries can be children of labels;
		// removing labels requires re-chaining the retained path to avoid orphaned subtrees.
		const pathWithoutLabels: SessionEntry[] = [];
		const replacementByLabelId = new Map<string, string>();
		const pendingLabelIds: string[] = [];
		let pathParentId: string | null = null;
		for (const entry of path) {
			if (entry.type === "label") {
				pendingLabelIds.push(entry.id);
				continue;
			}
			for (const labelId of pendingLabelIds) {
				replacementByLabelId.set(labelId, entry.id);
			}
			pendingLabelIds.length = 0;
			const normalized: SessionEntry =
				entry.type === "compaction"
					? {
							...entry,
							parentId: pathParentId,
							firstKeptEntryId:
								entry.firstKeptEntryId === entry.id
									? entry.id
									: (replacementByLabelId.get(entry.firstKeptEntryId) ?? entry.firstKeptEntryId),
						}
					: { ...entry, parentId: pathParentId };
			retainDeferredJournalImages(entry, normalized);
			pathWithoutLabels.push(normalized);
			pathParentId = entry.id;
		}

		const pathEntryIds = new Set(pathWithoutLabels.map((e) => e.id));
		let parentId = pathWithoutLabels.at(-1)?.id ?? null;
		const labelEntries: LabelEntry[] = [];
		for (const [targetId, label] of this.labelsById) {
			if (!pathEntryIds.has(targetId)) continue;
			const labelEntry: LabelEntry = {
				type: "label",
				id: reserveId(pathEntryIds),
				parentId,
				timestamp: this.labelTimestampsById.get(targetId)!,
				targetId,
				label,
			};
			labelEntries.push(labelEntry);
			parentId = labelEntry.id;
		}
		return [...pathWithoutLabels, ...labelEntries];
	}

	private _getActiveBranch(): ActiveBranch {
		const cached = activeBranches.get(this);
		if (cached?.fileEntries === this.fileEntries && cached.leafId === this.leafId) return cached;
		const path = buildSessionPath(this.fileEntries, this.leafId, this.byId);
		const branch = {
			fileEntries: this.fileEntries,
			leafId: this.leafId,
			path,
			...buildBranchContext(path),
		};
		activeBranches.set(this, branch);
		return branch;
	}

	/**
	 * Build the active, compaction-aware entry list for context/rendering.
	 * Uses tree traversal from current leaf.
	 */
	buildContextEntries(): SessionEntry[] {
		const { contextEntries } = this._getActiveBranch();
		this._markEntriesExposed(contextEntries);
		return withoutSummaryPosition(materializeJournalEntries(contextEntries));
	}

	/**
	 * Build the session context (what gets sent to the LLM).
	 * Uses tree traversal from current leaf.
	 */
	buildSessionProjection(): SessionProjection {
		const { contextEntries, settings } = this._getActiveBranch();
		this._markEntriesExposed(contextEntries);
		return projectContextEntries(materializeJournalEntries(contextEntries), settings);
	}

	buildSessionContext(): SessionContext {
		const { messages, thinkingLevel, model } = this.buildSessionProjection();
		return { messages, thinkingLevel, model };
	}

	/** Return whether the active branch projects at least one context message without materializing media. */
	hasSessionContextMessages(): boolean {
		const { contextEntries } = this._getActiveBranch();
		if (contextEntries.length === 0) return false;
		if (hasSummaryBlock(contextEntries[0])) return true;
		let deletedIds: Set<string> | undefined;
		for (const entry of contextEntries) {
			if (entry.type === "context_edit") {
				if (entry.replacement === null) {
					deletedIds ??= new Set();
					deletedIds.add(entry.targetId);
				} else {
					deletedIds?.delete(entry.targetId);
				}
			}
		}
		for (let index = 0; index < contextEntries.length; index++) {
			const entry = contextEntries[index]!;
			if (deletedIds?.has(entry.id)) continue;
			if (entry.type === "message") {
				if (isValidSessionMessage(entry.message)) return true;
				continue;
			}
			if (entry.type === "custom_message") return true;
			if (entry.type === "branch_summary" && entry.summary) return true;
			if (entry.type === "compaction" && index === 0) return true;
		}
		return false;
	}

	/**
	 * Get session header.
	 */
	getHeader(): SessionHeader | null {
		const h = this.fileEntries.find((e) => e.type === "session");
		if (h) this.markEntryExposed(h);
		return h ? (h as SessionHeader) : null;
	}

	/** Number of session entries (excludes header), without copying them like `getEntries()`. */
	getEntryCount(): number {
		return this.byId.size;
	}

	/**
	 * Get all session entries (excludes header). Metadata scans can defer disk-backed image and audio strings.
	 * The session is append-only: use appendXXX() to add entries, branch() to
	 * change the leaf pointer. Entries cannot be modified or deleted.
	 */
	getEntries(options?: { images: "defer" }): SessionEntry[] {
		const entries = this.fileEntries.filter((e): e is SessionEntry => e.type !== "session");
		this._markEntriesExposed(entries);
		return options ? entries : materializeJournalEntries(entries);
	}

	/**
	 * Get the session as a tree structure. Returns a shallow defensive copy of all entries.
	 * A well-formed session has exactly one root (first entry with parentId === null).
	 * Orphaned entries (broken parent chain) are also returned as roots.
	 */
	getTree(options?: { images: "defer" }): SessionTreeNode[] {
		const entries = this.getEntries(options);
		const nodeMap = new Map<string, SessionTreeNode>();
		const roots: SessionTreeNode[] = [];

		// Create nodes with resolved labels
		for (const entry of entries) {
			const label = this.labelsById.get(entry.id);
			const labelTimestamp = this.labelTimestampsById.get(entry.id);
			nodeMap.set(entry.id, { entry, children: [], label, labelTimestamp });
		}

		// Build tree
		for (const entry of entries) {
			const node = nodeMap.get(entry.id)!;
			if (entry.parentId === null || entry.parentId === entry.id) {
				roots.push(node);
			} else {
				const parent = nodeMap.get(entry.parentId);
				if (parent) {
					parent.children.push(node);
				} else {
					// Orphan - treat as root
					roots.push(node);
				}
			}
		}

		// Sort children by timestamp (oldest first, newest at bottom)
		// Use iterative approach to avoid stack overflow on deep trees
		const stack: SessionTreeNode[] = [...roots];
		while (stack.length > 0) {
			const node = stack.pop()!;
			node.children.sort((a, b) => new Date(a.entry.timestamp).getTime() - new Date(b.entry.timestamp).getTime());
			stack.push(...node.children);
		}

		return roots;
	}

	// =========================================================================
	// Branching
	// =========================================================================

	/**
	 * Start a new branch from an earlier entry.
	 * Moves the leaf pointer to the specified entry. The next appendXXX() call
	 * will create a child of that entry, forming a new branch. Existing entries
	 * are not modified or deleted.
	 */
	branch(branchFromId: string): void {
		this.beforeMutation?.();
		if (!this.byId.has(branchFromId)) {
			throw new Error(`Entry ${branchFromId} not found`);
		}
		this.leafId = branchFromId;
		activeBranches.delete(this);
	}

	/**
	 * Reset the leaf pointer to null (before any entries).
	 * The next appendXXX() call will create a new root entry (parentId = null).
	 * Use this when navigating to re-edit the first user message.
	 */
	resetLeaf(): void {
		this.beforeMutation?.();
		this.leafId = null;
		activeBranches.delete(this);
	}

	/**
	 * Start a new branch with a summary of the abandoned path.
	 * Same as branch(), but also appends a branch_summary entry that captures
	 * context from the abandoned conversation path.
	 */
	branchWithSummary(
		branchFromId: string | null,
		summary: string,
		details?: unknown,
		fromHook?: boolean,
		usage?: Usage,
	): string {
		this.beforeMutation?.();
		if (branchFromId !== null && !this.byId.has(branchFromId)) {
			throw new Error(`Entry ${branchFromId} not found`);
		}
		const fromId = this.leafId ?? "root";
		this.leafId = branchFromId;
		activeBranches.delete(this);
		const entry: BranchSummaryEntry = {
			type: "branch_summary",
			id: generateId(this.byId),
			parentId: branchFromId,
			timestamp: new Date().toISOString(),
			fromId,
			summary,
			details,
			usage,
			fromHook,
		};
		this._appendEntry(entry);
		return entry.id;
	}

	/**
	 * Create a new session file containing only the path from root to the specified leaf.
	 * Useful for extracting a single conversation path from a branched session.
	 * Returns the new session file path, or undefined if not persisting.
	 */
	createBranchedSession(leafId: string): string | undefined {
		this.beforeMutation?.();
		const previousSessionFile = this.sessionFile;
		const cacheSessionId = this.getCacheSessionId();
		const path = this.getBranch(leafId, { images: "defer" });
		if (path.length === 0) {
			throw new Error(`Entry ${leafId} not found`);
		}

		const branchEntries = this._normalizeBranchEntries(path);
		const newSessionId = createSessionId();
		const timestamp = new Date().toISOString();
		const fileTimestamp = timestamp.replace(/[:.]/g, "-");
		const newSessionFile = join(this.getSessionDir(), `${fileTimestamp}_${newSessionId}.jsonl`);

		const header: SessionHeader = {
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: newSessionId,
			timestamp,
			cwd: this.cwd,
			parentSession: this.persist ? previousSessionFile : undefined,
			cacheSessionId,
		};

		this._closeAppendHandle();
		this.fileEntries = [header, ...branchEntries];
		this.sessionId = newSessionId;
		if (this.persist) {
			this.sessionFile = newSessionFile;
			this.journalBlobDir = undefined;
			this.journal = { status: "deferred" };
			this._buildIndex();

			// Use the same rule as _persist(): write now if the branched path already
			// has a conversation, otherwise let _persist() create the file later.
			if (this._hasConversation()) {
				this._rewriteFile();
			}

			return newSessionFile;
		}

		this._buildIndex();
		return undefined;
	}

	/**
	 * Create a new session.
	 * @param cwd Working directory (stored in session header)
	 * @param sessionDir Optional session directory. If omitted, uses default (~/.pi/agent/sessions/<encoded-cwd>/).
	 */
	static create(cwd: string, sessionDir?: string, options?: SessionManagerOptions): SessionManager {
		return new SessionManager(cwd, sessionDir, undefined, true, options);
	}

	/** Complete-state restore uses prevalidated entries and never parses/repairs a live journal. */
	static fromWorkingSession(
		cwd: string,
		customSessionDir: string | undefined,
		sessionFile: string | undefined,
		entries: FileEntry[],
		leafId: string | null,
		agentDir?: string,
		verifiedJournal?: {
			dev: bigint;
			ino: bigint;
			size: bigint;
			mtimeNs?: bigint;
			ctimeNs?: bigint;
			lineDigests?: JournalLineDigests;
		},
	): SessionManager {
		const manager = new SessionManager(
			cwd,
			customSessionDir,
			undefined,
			sessionFile !== undefined,
			agentDir !== undefined ? { agentDir } : undefined,
			entries,
		);
		manager.sessionFile = sessionFile;
		if (sessionFile !== undefined && verifiedJournal !== undefined) manager._journalBlobStore(sessionFile);
		manager.expectedJournalIdentity = verifiedJournal;
		manager.journal =
			sessionFile !== undefined && verifiedJournal !== undefined
				? {
						status: "owned",
						writtenEntryCount: manager.fileEntries.length,
						encoder: new JournalEntryEncoder(manager.fileEntries),
						checkSeparator: true,
						lineDigests: verifiedJournal.lineDigests,
					}
				: { status: "deferred" };
		if (leafId === null) manager.resetLeaf();
		else manager.branch(leafId);
		manager.flushWorkingSession();
		return manager;
	}

	/** Save boundaries force even setup-only state and entries left by failed writes to disk, or throw. */
	flushWorkingSession(): void {
		if (!this.persist || !this.sessionFile) return;
		this._closeAppendHandle();
		if (this.journal.status === "deferred") {
			mkdirSync(dirname(this.sessionFile), { recursive: true });
			let fd: number;
			try {
				fd = openSync(this.sessionFile, "wx", 0o600);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "EEXIST") {
					throw new Error("Native working session journal differs from saved state; refusing to overwrite it");
				}
				throw error;
			}
			let written: { entries: FileEntry[]; lineDigests: JournalLineDigests };
			const encoder = new JournalEntryEncoder();
			try {
				written = this._writeEntriesToFd(fd, this.sessionFile, encoder);
				fsyncSync(fd);
			} catch (error) {
				closeSync(fd);
				try {
					unlinkSync(this.sessionFile);
				} catch {}
				throw error;
			}
			closeSync(fd);
			this._applyDeferredEntries(written.entries);
			this.journal = {
				status: "owned",
				writtenEntryCount: this.fileEntries.length,
				encoder,
				lineDigests: written.lineDigests,
			};
			return;
		}
		this._writeUnwritten(this.sessionFile, this.journal);
		let fd: number;
		try {
			fd = openSync(this.sessionFile, "r");
		} catch (error) {
			if (this.expectedJournalIdentity && (error as NodeJS.ErrnoException).code === "ENOENT") {
				throw new Error("Native working session journal differs from saved state; refusing to overwrite it");
			}
			throw error;
		}
		try {
			if (this.expectedJournalIdentity) {
				const { dev, ino, size, mtimeNs, ctimeNs } = fstatSync(fd, { bigint: true });
				if (
					dev !== this.expectedJournalIdentity.dev ||
					ino !== this.expectedJournalIdentity.ino ||
					size !== this.expectedJournalIdentity.size ||
					(this.expectedJournalIdentity.mtimeNs !== undefined &&
						mtimeNs !== this.expectedJournalIdentity.mtimeNs) ||
					(this.expectedJournalIdentity.ctimeNs !== undefined && ctimeNs !== this.expectedJournalIdentity.ctimeNs)
				) {
					throw new Error("Native working session journal differs from saved state; refusing to overwrite it");
				}
				this.expectedJournalIdentity = undefined;
			}
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
	}

	/**
	 * Open a specific session file.
	 * @param path Path to session file
	 * @param sessionDir Optional session directory for /new, /fork and /clone. If omitted, uses the default of the
	 *   session's cwd (~/.pi/agent/sessions/<encoded-cwd>/), wherever the file itself is.
	 * @param cwdOverride Optional cwd override instead of the session header cwd.
	 */
	static open(
		path: string,
		sessionDir?: string,
		cwdOverride?: string,
		options?: SessionDirectoryOptions,
	): SessionManager {
		const resolvedPath = resolvePath(path);
		let header: SessionHeader | null = null;
		let preloaded: LoadedJournalEntries | undefined;
		if (cwdOverride === undefined && existsSync(resolvedPath)) {
			try {
				header = readSessionHeader(resolvedPath);
			} catch (error) {
				if (!(error instanceof SessionHeaderScanLimitError)) throw error;
				// The bounded scan is only a discovery optimization. A full load remains
				// authoritative for legacy files with very large headers or prefixes.
				const blobStore = resolveJournalBlobStore(resolvedPath, options?.agentDir, sessionDir);
				preloaded = readResolvedJournalEntriesWithDigests(resolvedPath, "defer", blobStore);
				const firstEntry = preloaded.entries[0];
				header = firstEntry?.type === "session" ? firstEntry : null;
			}
		}
		const cwd = cwdOverride ?? (header ? getSessionHeaderCwd(header) : undefined) ?? process.cwd();
		return new SessionManager(
			cwd,
			sessionDir,
			resolvedPath,
			true,
			options?.agentDir !== undefined ? { agentDir: options.agentDir } : undefined,
			preloaded?.entries,
			preloaded?.lineDigests,
		);
	}

	/**
	 * Continue the most recent session, or create new if none.
	 * @param cwd Working directory
	 * @param sessionDir Optional session directory. If omitted, uses default (~/.pi/agent/sessions/<encoded-cwd>/).
	 */
	static continueRecent(cwd: string, sessionDir?: string, options?: SessionDirectoryOptions): SessionManager {
		const defaultDir = getDefaultSessionDirPath(cwd, options?.agentDir);
		const dir = sessionDir ? normalizePath(sessionDir) : defaultDir;
		const filterCwd = sessionDir !== undefined && !pathsEqual(dir, defaultDir);
		const mostRecent = findMostRecentSession(dir, filterCwd ? cwd : undefined);
		const managerOptions = options?.agentDir !== undefined ? { agentDir: options.agentDir } : undefined;
		if (mostRecent) {
			return new SessionManager(cwd, sessionDir, mostRecent, true, managerOptions);
		}
		return new SessionManager(cwd, sessionDir, undefined, true, managerOptions);
	}

	/** Create an in-memory session (no file persistence), optionally from entries held outside the filesystem. */
	static inMemory(
		cwd: string = process.cwd(),
		options?: SessionManagerOptions,
		entries?: FileEntry[],
	): SessionManager {
		return new SessionManager(cwd, undefined, undefined, false, options, entries);
	}

	/**
	 * Fork a session from another project directory into the current project.
	 * Creates a new session in the target cwd with the full history from the source session.
	 * @param sourcePath Path to the source session file
	 * @param targetCwd Target working directory (where the new session will be stored)
	 * @param sessionDir Optional session directory. If omitted, uses default for targetCwd.
	 */
	static forkFrom(
		sourcePath: string,
		targetCwd: string,
		sessionDir?: string,
		options?: SessionManagerOptions,
	): SessionManager {
		const resolvedSourcePath = resolvePath(sourcePath);
		const fork = SessionManager.create(targetCwd, sessionDir, { ...options, parentSession: resolvedSourcePath });
		mkdirSync(fork.sessionDir, { recursive: true });
		const newSessionFile = resolvePath(fork.sessionFile!);
		fork.sessionFile = newSessionFile;
		const fd = openSync(newSessionFile, "wx", 0o600);
		let complete = false;
		try {
			const chunk = Buffer.allocUnsafe(SESSION_IO_BUFFER_SIZE);
			let used = 0;
			const { dev, ino } = fstatSync(fd, { bigint: true });
			const blobStore = fork._journalBlobStore(newSessionFile);
			// Look for available blobs nearest the source first. Only then assume a containing
			// custom directory is the shared store for missing blobs.
			const missing =
				sessionDir && pathsEqual(resolveBlobDir(resolvedSourcePath, options?.agentDir, sessionDir), blobStore.dir)
					? "preserve"
					: "reject";
			const journal = { path: newSessionFile, blobStore, dev, ino };
			const encoder = new JournalEntryEncoder();
			const decoder = new JournalEntryDecoder();
			const history = new JournalHistory();
			let offset = 0;
			visitForkSource(resolvedSourcePath, options?.agentDir, (source, original) => {
				let bytes: Buffer;
				if (source.type === "session") {
					const header = fork.getHeader()!;
					header.cacheSessionId = source.cacheSessionId ?? source.id;
					bytes = Buffer.from(JSON.stringify(header));
				} else {
					const prepared = prepareJournalEntry(source, blobStore.dir, missing);
					let entry = source;
					if (original && prepared === source && canCopyJournalLine(source)) {
						bytes = original;
					} else {
						const serialized = encoder.serialize(prepared);
						bytes = Buffer.from(serialized);
						entry = decoder.hydrate(JSON.parse(serialized) as SessionEntry);
					}
					const deferred = deferJournalImages(entry, bytes, offset, journal);
					fork.fileEntries.push(deferred);
					fork._indexEntry(deferred);
					history.track(deferred, bytes, offset, newSessionFile);
				}
				offset += bytes.length + 1;
				// The visitor reuses its read buffer. Copy only into a bounded output buffer.
				let pos = 0;
				while (pos < bytes.length) {
					const copied = bytes.copy(chunk, used, pos);
					pos += copied;
					used += copied;
					if (used === chunk.length) {
						writeFileSync(fd, chunk);
						used = 0;
					}
				}
				chunk[used++] = 10;
			});
			if (used) writeFileSync(fd, chunk.subarray(0, used));
			fork.journal = { status: "owned", writtenEntryCount: fork.fileEntries.length, encoder, checkSeparator: true };
			complete = true;
		} finally {
			closeSync(fd);
			if (!complete) unlinkSync(newSessionFile);
		}

		return fork;
	}

	/**
	 * Find an exact session ID without loading transcript bodies.
	 * @param cwd Working directory (used to compute default session directory)
	 * @param id Exact session ID
	 * @param sessionDir Optional session directory. If omitted, uses default (~/.pi/agent/sessions/<encoded-cwd>/).
	 */
	static findById(
		cwd: string,
		id: string,
		sessionDir?: string,
		options?: SessionDirectoryOptions,
	): string | undefined {
		const defaultDir = getDefaultSessionDirPath(cwd, options?.agentDir);
		const dir = sessionDir ? normalizePath(sessionDir) : defaultDir;
		const filterCwd = sessionDir !== undefined && !pathsEqual(dir, defaultDir);
		const resolvedCwd = resolvePath(cwd);

		try {
			const files = readdirSync(dir).filter((file) => file.endsWith(".jsonl"));
			const suffix = `_${id}.jsonl`;
			const candidate = files.find((file) => file.endsWith(suffix));
			const matches = (file: string) => {
				const path = join(dir, file);
				const header = readSessionHeaderForDiscovery(path);
				return header?.id === id && (!filterCwd || sessionCwdMatches(getSessionHeaderCwd(header), resolvedCwd));
			};
			// The name is a hint, not an ID: a renamed copy earlier in directory order must still win.
			const found = candidate && matches(candidate);
			const index = found && files[0] !== candidate ? readSessionIndexSync(dir) : undefined;
			for (const file of files) {
				if (file === candidate) {
					if (found) return join(dir, file);
					continue;
				}
				const cached = index?.[file];
				if (cached?.valid && cached.id !== id) {
					try {
						if (indexStatMatches(cached, statSync(join(dir, file)))) continue;
					} catch {
						// Discovery tolerates a single inaccessible or concurrently removed file.
					}
				}
				if (matches(file)) return join(dir, file);
			}
		} catch {
			// Exact session discovery is best-effort, matching list().
		}
		return undefined;
	}

	/**
	 * List all sessions for a directory.
	 * @param cwd Working directory (used to compute default session directory)
	 * @param sessionDir Optional session directory. If omitted, uses default (~/.pi/agent/sessions/<encoded-cwd>/).
	 * @param onProgress Optional callback for progress updates (loaded, total)
	 */
	static async list(
		cwd: string,
		sessionDir?: string,
		onProgress?: SessionListProgress,
		signal?: AbortSignal,
		options?: SessionDirectoryOptions,
	): Promise<SessionInfo[]> {
		return listProjectSessions(cwd, sessionDir, { onProgress, signal, agentDir: options?.agentDir });
	}

	/**
	 * List session summaries for a directory using the per-directory metadata index.
	 * Returned rows set `isSummary: true`, `allMessagesText: ""`, and a 512-code-point `firstMessage` preview.
	 * @param cwd Working directory (used to compute default session directory)
	 * @param sessionDir Optional session directory. If omitted, uses default (~/.pi/agent/sessions/<encoded-cwd>/).
	 * @param onProgress Optional callback for progress updates (loaded, total)
	 */
	static async listSummaries(
		cwd: string,
		sessionDir?: string,
		onProgress?: SessionListProgress,
		signal?: AbortSignal,
		options?: SessionDirectoryOptions,
	): Promise<SessionInfo[]> {
		return listProjectSessionSummaries(cwd, sessionDir, { onProgress, signal, agentDir: options?.agentDir });
	}

	/**
	 * List all sessions across all project directories.
	 * @param onProgress Optional callback for progress updates (loaded, total)
	 */
	static async listAll(onProgress?: SessionListProgress, signal?: AbortSignal): Promise<SessionInfo[]>;
	static async listAll(
		sessionDir?: string,
		onProgress?: SessionListProgress,
		signal?: AbortSignal,
		options?: SessionDirectoryOptions,
	): Promise<SessionInfo[]>;
	static async listAll(
		sessionDirOrOnProgress?: string | SessionListProgress,
		onProgressOrSignal?: SessionListProgress | AbortSignal,
		signal?: AbortSignal,
		options?: SessionDirectoryOptions,
	): Promise<SessionInfo[]> {
		const progress =
			typeof sessionDirOrOnProgress === "function"
				? sessionDirOrOnProgress
				: typeof onProgressOrSignal === "function"
					? onProgressOrSignal
					: undefined;
		const abortSignal =
			typeof sessionDirOrOnProgress === "string" || typeof onProgressOrSignal === "function"
				? signal
				: (onProgressOrSignal ?? signal);
		return listAllSessions(typeof sessionDirOrOnProgress === "string" ? sessionDirOrOnProgress : undefined, {
			onProgress: progress,
			signal: abortSignal,
			agentDir: options?.agentDir,
		});
	}

	/**
	 * List all session summaries across all project directories using per-directory metadata indexes.
	 * Returned rows set `isSummary: true`, `allMessagesText: ""`, and a 512-code-point `firstMessage` preview.
	 * @param onProgress Optional callback for progress updates (loaded, total)
	 */
	static async listAllSummaries(onProgress?: SessionListProgress, signal?: AbortSignal): Promise<SessionInfo[]>;
	static async listAllSummaries(
		sessionDir?: string,
		onProgress?: SessionListProgress,
		signal?: AbortSignal,
		options?: SessionDirectoryOptions,
	): Promise<SessionInfo[]>;
	static async listAllSummaries(
		sessionDirOrOnProgress?: string | SessionListProgress,
		onProgressOrSignal?: SessionListProgress | AbortSignal,
		signal?: AbortSignal,
		options?: SessionDirectoryOptions,
	): Promise<SessionInfo[]> {
		const progress =
			typeof sessionDirOrOnProgress === "function"
				? sessionDirOrOnProgress
				: typeof onProgressOrSignal === "function"
					? onProgressOrSignal
					: undefined;
		const abortSignal =
			typeof sessionDirOrOnProgress === "string" || typeof onProgressOrSignal === "function"
				? signal
				: (onProgressOrSignal ?? signal);
		return listAllSessionSummaries(typeof sessionDirOrOnProgress === "string" ? sessionDirOrOnProgress : undefined, {
			onProgress: progress,
			signal: abortSignal,
			agentDir: options?.agentDir,
		});
	}
}
