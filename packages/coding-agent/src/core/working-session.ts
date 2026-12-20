import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { addAbortListener } from "node:events";
import { existsSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { isDeepStrictEqual, types } from "node:util";
import { crc32 } from "node:zlib";
import { copyJson, isJsonValue } from "@earendil-works/chord/json";
import type { AgentMessage, ThinkingLevel } from "@earendil-works/pi-agent-core";
import { isDocumentAttachment, isVideoContent, type Message } from "@earendil-works/pi-ai";
import { ENV_AGENT_DIR } from "../config.ts";
import { raceWithAbortSignal } from "../utils/abort.ts";
import { assertPrivateFilePath, atomicWriteFileSync } from "../utils/atomic-file.ts";
import { resolvePath } from "../utils/paths.ts";
import { jsonChunks, readJsonFileSync } from "../utils/streaming-file.ts";
import type { ExtensionRunner } from "./extensions/runner.ts";
import {
	JournalEntryDecoder,
	normalizeJournalNumbersInPlace,
	sameJournalEntryJson,
	sameJournalJson,
} from "./journal-entries.ts";
import {
	deferAttestedJournalImages,
	hasDeferredJournalImages,
	materializeJournalEntry,
	parseDeferredJournalLine,
	resolveJournalBlobStore,
	sameDeferredJournalImages,
	visitJournalLines,
} from "./journal-images.ts";
import type { BashExecutionMessage, CustomMessage } from "./messages.ts";
import {
	assertValidSessionId,
	type FileEntry,
	type SessionEntry,
	type SessionHeader,
	SessionManager,
} from "./session-manager.ts";
import {
	getToolListError,
	isToolModifier,
	type Settings,
	type WorkingSessionSettingsLayers,
} from "./settings-manager.ts";
import type { NormalizedBuildSystemPromptOptions } from "./system-prompt.ts";

export type WorkingSessionBoundary = "turn" | "settled";

/** Digest of a flushed session journal file referenced by a same-host working-session handoff. */
export interface WorkingSessionJournal {
	bytes: number;
	crc32: number;
	entryCount: number;
	entryIdsSha256: string;
}

/** Complete private state. Executable tools, credentials and callback memory stay with their native owners. */
export interface WorkingSession {
	version: 1;
	createdAt: string;
	boundary: WorkingSessionBoundary;
	/** Only for the continuation accompanying a managed restart; not part of subsequent captures. */
	restartMessageSource?: "user" | "shell";
	cwd: string;
	sessionFile?: string;
	sessionDir: string;
	/** Absent in older snapshots; their resolved directory is treated as default if it matches the cwd's default. */
	usesDefaultSessionDir?: boolean;
	header: SessionHeader;
	entries: SessionEntry[];
	/** Present when a saved-journal snapshot attests `sessionFile` by byte length, CRC-32, and entry IDs instead of inline `entries` on disk. */
	journal?: WorkingSessionJournal;
	leafId: string | null;
	model?: { provider: string; id: string };
	thinkingLevel: ThinkingLevel;
	/** Active mode. Pending deadline renewals live on the selected journal path, not the process. */
	persistent?: boolean;
	scopedModels: Array<{ provider: string; id: string; thinkingLevel?: ThinkingLevel }>;
	activeTools: string[];
	pendingTools: string[];
	activatedTools?: string[];
	deactivatedTools?: string[];
	allowedTools?: string[];
	excludedTools?: string[];
	usesDefaultTools: boolean;
	defaultToolModifiers: string[];
	steering: AgentMessage[];
	followUp: AgentMessage[];
	steeringText: string[];
	followUpText: string[];
	nextTurn: CustomMessage[];
	pendingCustom: CustomMessage[];
	pendingBash: BashExecutionMessage[];
	steeringMode: "all" | "one-at-a-time";
	followUpMode: "all" | "one-at-a-time";
	settings: Settings;
	settingsLayers: WorkingSessionSettingsLayers;
	prompt: NormalizedBuildSystemPromptOptions;
	runPrompt?: NormalizedBuildSystemPromptOptions;
	flags: Array<[string, boolean | string]>;
	launch?: WorkingSessionLaunch;
	mode?: { kind: string; data: unknown };
}

/** Resource selection, never consumed input or auth. CLI paths are normalized before capture. */
export interface WorkingSessionLaunch {
	agentDir: string;
	extensions: string[];
	skills: string[];
	prompts: string[];
	themes: string[];
	noExtensions?: boolean;
	disabledBuiltinExtensions?: string[];
	noSkills?: boolean;
	noPromptTemplates?: boolean;
	noThemes?: boolean;
	noContextFiles?: boolean;
	systemPrompt?: string;
	appendSystemPrompt?: string[];
	trustProject?: boolean;
	offline?: boolean;
}

export interface WorkingSessionSaveEvent {
	type: "working_session_save";
	boundary: WorkingSessionBoundary;
	/** Ends only on release, including preparation failure or connection loss. */
	signal: AbortSignal;
	invalidate(reason: string): void;
	/** Only valid during this handler dispatch. Other mutation APIs remain guarded. */
	appendEntry(customType: string, data?: unknown): void;
}

export interface WorkingSessionReadiness {
	blockers?: string[];
}

/** SDK/mode owners use the same strict hook as extensions. Unsupported memory waits veto sleep. */
export interface WorkingSessionHost {
	kind: string;
	readiness(
		event: WorkingSessionSaveEvent,
	): Promise<WorkingSessionReadiness> | Promise<void> | WorkingSessionReadiness | void;
	capture(): unknown;
	restore(data: unknown): void;
}

export interface WorkingSessionHold {
	readonly state: WorkingSession;
	readonly boundary: WorkingSessionBoundary;
	readonly sleepReady: boolean;
	readonly blockers: readonly string[];
	readonly signal: AbortSignal;
	readonly invalidated: AbortSignal;
	assertHeld(): void;
	release(): Promise<void>;
}

type Json = Record<string, unknown>;
type Check = (value: Json, path: string) => void;
type FieldType = "string" | "number" | "boolean";

function record(value: unknown): value is Json {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function strings(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((item: unknown) => typeof item === "string");
}

/** Every rejection names the field that failed, such as `entries[12].message.content[0].type`. */
function fail(path: string): never {
	throw new Error(`Invalid native working session at ${path}`);
}

/** Fail at the first of `keys` whose value is not of `type`. */
function fields(value: Json, path: string, type: FieldType, ...keys: string[]): void {
	for (const key of keys) if (typeof value[key] !== type) fail(`${path}.${key}`);
}

/** As `fields`, for keys that may be absent. */
function optionalFields(value: Json, path: string, type: FieldType, ...keys: string[]): void {
	for (const key of keys) if (value[key] !== undefined && typeof value[key] !== type) fail(`${path}.${key}`);
}

/** Fail unless `value` is an array whose items all pass `item`. */
function list(value: unknown, path: string, item: (value: unknown, path: string) => void): void {
	if (!Array.isArray(value)) fail(path);
	for (let index = 0; index < value.length; index++) item(value[index], `${path}[${index}]`);
}

/** The check a table holds for a tag read from JSON; inherited keys such as "constructor" are not tags. */
function lookup<Tag extends string>(table: Record<Tag, Check>, tag: unknown): Check | undefined {
	return typeof tag === "string" && Object.hasOwn(table, tag) ? table[tag as Tag] : undefined;
}

// Keyed by pi-ai's content block types: a block type added there fails the build until it has a check here.
const contentBlocks: Record<Exclude<Message["content"], string>[number]["type"], Check> = {
	text: (part, path) => fields(part, path, "string", "text"),
	image: (part, path) => fields(part, path, "string", "data", "mimeType"),
	audio: (part, path) => fields(part, path, "string", "data", "mimeType"),
	video: (part, path) => {
		if (!isVideoContent(part)) fail(path);
	},
	document: (part, path) => {
		if (!isDocumentAttachment(part)) fail(path);
	},
	thinking: (part, path) => fields(part, path, "string", "thinking"),
	toolCall: (part, path) => {
		fields(part, path, "string", "id", "name");
		if (!record(part.arguments)) fail(`${path}.arguments`);
	},
};

function block(value: unknown, path: string): void {
	if (!record(value)) fail(path);
	const check = lookup(contentBlocks, value.type);
	if (!check) fail(`${path}.type`);
	check(value, path);
}

function content(value: unknown, path: string): void {
	if (typeof value !== "string") list(value, path, block);
}

// Keyed by every role this build declares, pi-ai's and Pi's own: a role added to either fails the build until it
// has a check here.
const messageRoles: Record<AgentMessage["role"], Check> = {
	user: (value, path) => content(value.content, `${path}.content`),
	system: (value, path) => content(value.content, `${path}.content`),
	assistant: (value, path) => {
		list(value.content, `${path}.content`, block);
		fields(value, path, "string", "api", "provider", "model", "stopReason");
		if (!record(value.usage)) fail(`${path}.usage`);
	},
	toolResult: (value, path) => {
		list(value.content, `${path}.content`, block);
		fields(value, path, "string", "toolCallId", "toolName");
		fields(value, path, "boolean", "isError");
	},
	custom: (value, path) => {
		fields(value, path, "string", "customType");
		fields(value, path, "boolean", "display");
		content(value.content, `${path}.content`);
	},
	bashExecution: (value, path) => {
		fields(value, path, "string", "command", "output");
		fields(value, path, "boolean", "cancelled", "truncated");
		optionalFields(value, path, "number", "exitCode");
	},
	branchSummary: (value, path) => {
		fields(value, path, "string", "summary");
		if (value.fromId !== null && typeof value.fromId !== "string") fail(`${path}.fromId`);
	},
	compactionSummary: (value, path) => {
		fields(value, path, "string", "summary");
		fields(value, path, "number", "tokensBefore");
	},
};

/** A message; `role`, when given, is the only role admitted. */
function message(value: unknown, path: string, role?: AgentMessage["role"]): void {
	if (!record(value)) fail(path);
	if (typeof value.role !== "string" || !value.role || (role && value.role !== role)) fail(`${path}.role`);
	// AgentMessage is declaration-merged; extension roles own their JSON payload schema.
	const check = lookup(messageRoles, value.role);
	if (!check) return;
	fields(value, path, "number", "timestamp");
	check(value, path);
}

function prompt(value: unknown, path: string): void {
	if (!record(value)) fail(path);
	if (typeof value.cwd !== "string" || !isAbsolute(value.cwd)) fail(`${path}.cwd`);
	if (value.host !== undefined) {
		if (!record(value.host)) fail(`${path}.host`);
		fields(value.host, `${path}.host`, "string", "platform", "release", "arch", "nodeVersion");
		optionalFields(value.host, `${path}.host`, "string", "shell");
	}
	if (value.model !== undefined) {
		if (!record(value.model)) fail(`${path}.model`);
		fields(value.model, `${path}.model`, "string", "id", "name", "provider");
	}
	optionalFields(value, path, "string", "customPrompt", "forceSystemPrompt");
	fields(value, path, "string", "appendSystemPrompt");
	for (const key of ["selectedTools", "hiddenTools", "promptGuidelines"])
		if (!strings(value[key])) fail(`${path}.${key}`);
	const dictionary = (key: string, item: (value: unknown) => boolean) => {
		const entries = value[key];
		if (!record(entries)) fail(`${path}.${key}`);
		for (const [name, entry] of Object.entries(entries))
			if (entry !== undefined && !item(entry)) fail(`${path}.${key}.${name}`);
	};
	dictionary("toolSnippets", (item) => typeof item === "string");
	dictionary("sections", (item) => typeof item === "string");
	dictionary("toolGuidelines", strings);
	list(value.contextFiles, `${path}.contextFiles`, (file, at) => {
		if (!record(file)) fail(at);
		fields(file, at, "string", "path", "content");
	});
	list(value.skills, `${path}.skills`, (skill, at) => {
		if (!record(skill)) fail(at);
		fields(skill, at, "string", "name", "description", "filePath", "baseDir");
		if (!record(skill.sourceInfo)) fail(`${at}.sourceInfo`);
		fields(skill, at, "boolean", "disableModelInvocation");
	});
}

function validateWorkingSessionEntry(entry: unknown, at: string, ids: Set<string>): void {
	if (!record(entry)) fail(at);
	if (typeof entry.id !== "string" || !entry.id || ids.has(entry.id)) fail(`${at}.id`);
	fields(entry, at, "string", "timestamp", "type");
	if (entry.parentId !== null && (typeof entry.parentId !== "string" || !ids.has(entry.parentId)))
		fail(`${at}.parentId`);
	// Other types, such as pre-1.0 fork `context_window` boundaries, round-trip as opaque journal records
	// because the session loader keeps them; the restored journal must still match the file byte for byte.
	switch (entry.type) {
		case "message":
			message(entry.message, `${at}.message`);
			break;
		case "thinking_level_change":
			fields(entry, at, "string", "thinkingLevel");
			break;
		case "model_change":
			fields(entry, at, "string", "provider", "modelId");
			break;
		case "usage":
			fields(entry, at, "string", "kind", "provider", "model");
			if (!record(entry.usage)) fail(`${at}.usage`);
			break;
		case "compaction":
			fields(entry, at, "string", "summary");
			if (
				typeof entry.firstKeptEntryId !== "string" ||
				(entry.firstKeptEntryId !== entry.id && !ids.has(entry.firstKeptEntryId))
			)
				fail(`${at}.firstKeptEntryId`);
			fields(entry, at, "number", "tokensBefore");
			if (entry.systemMessage !== undefined) message(entry.systemMessage, `${at}.systemMessage`, "system");
			if (entry.toolUpdate !== undefined) message(entry.toolUpdate, `${at}.toolUpdate`, "system");
			break;
		case "branch_summary":
			// Provenance may name "root" or an abandoned path omitted by createBranchedSession().
			fields(entry, at, "string", "summary", "fromId");
			break;
		case "custom":
			fields(entry, at, "string", "customType");
			break;
		case "label":
			if (typeof entry.targetId !== "string" || !ids.has(entry.targetId)) fail(`${at}.targetId`);
			optionalFields(entry, at, "string", "label");
			break;
		case "session_info":
			optionalFields(entry, at, "string", "name");
			break;
		case "custom_message":
			fields(entry, at, "string", "customType");
			fields(entry, at, "boolean", "display");
			content(entry.content, `${at}.content`);
			break;
		case "context_edit":
			if (typeof entry.targetId !== "string" || !ids.has(entry.targetId)) fail(`${at}.targetId`);
			if (entry.replacement !== null) {
				if (!record(entry.replacement)) fail(`${at}.replacement`);
				content(entry.replacement.content, `${at}.replacement.content`);
			}
			break;
	}
	ids.add(entry.id);
}

function validateWorkingSession(value: unknown, wire = false): WorkingSession {
	if (!record(value)) fail("(root)");
	if (value.version !== 1) fail("version");
	if (!["turn", "settled"].includes(String(value.boundary))) fail("boundary");
	if (
		value.restartMessageSource !== undefined &&
		value.restartMessageSource !== "user" &&
		value.restartMessageSource !== "shell"
	)
		fail("restartMessageSource");
	if (typeof value.cwd !== "string" || !isAbsolute(value.cwd)) fail("cwd");
	if (typeof value.sessionDir !== "string" || (value.sessionDir !== "" && !isAbsolute(value.sessionDir)))
		fail("sessionDir");
	if (value.usesDefaultSessionDir !== undefined && typeof value.usesDefaultSessionDir !== "boolean")
		fail("usesDefaultSessionDir");
	if (typeof value.createdAt !== "string") fail("createdAt");
	if (value.sessionFile !== undefined && (typeof value.sessionFile !== "string" || !isAbsolute(value.sessionFile)))
		fail("sessionFile");
	if (!record(value.header)) fail("header");
	if (value.header.type !== "session") fail("header.type");
	if (value.header.version !== 3) fail("header.version");
	if (typeof value.header.id !== "string") fail("header.id");
	fields(value.header, "header", "string", "cwd", "timestamp");
	assertValidSessionId(value.header.id);
	const hasJournal = value.journal !== undefined;
	if (hasJournal) {
		if (value.sessionFile === undefined) fail("sessionFile");
		if (!record(value.journal)) fail("journal");
		if (
			typeof value.journal.bytes !== "number" ||
			!Number.isSafeInteger(value.journal.bytes) ||
			value.journal.bytes < 0
		) {
			fail("journal.bytes");
		}
		if (
			typeof value.journal.crc32 !== "number" ||
			!Number.isInteger(value.journal.crc32) ||
			value.journal.crc32 < 0 ||
			value.journal.crc32 > 0xffffffff
		) {
			fail("journal.crc32");
		}
		if (
			typeof value.journal.entryCount !== "number" ||
			!Number.isSafeInteger(value.journal.entryCount) ||
			value.journal.entryCount < 0
		) {
			fail("journal.entryCount");
		}
		if (typeof value.journal.entryIdsSha256 !== "string" || !/^[a-f0-9]{64}$/.test(value.journal.entryIdsSha256)) {
			fail("journal.entryIdsSha256");
		}
		if (wire) {
			if (value.entries !== undefined) fail("entries");
			value.entries = [];
		} else if (value.entries === undefined) {
			value.entries = [];
		}
	}
	const ids = new Set<string>();
	list(value.entries, "entries", (entry, at) => validateWorkingSessionEntry(entry, at, ids));
	if (hasJournal && (value.entries as unknown[]).length === 0) {
		if (value.leafId !== null && (typeof value.leafId !== "string" || !value.leafId)) fail("leafId");
	} else if (value.leafId !== null && (typeof value.leafId !== "string" || !ids.has(value.leafId))) {
		fail("leafId");
	}
	for (const name of ["activeTools", "pendingTools", "steeringText", "followUpText"])
		if (!strings(value[name])) fail(name);
	for (const name of ["allowedTools", "excludedTools"])
		if (value[name] !== undefined && !strings(value[name])) fail(name);
	const needsToolDeltas = value.usesDefaultTools === true && value.allowedTools === undefined;
	for (const name of ["activatedTools", "deactivatedTools"])
		if ((needsToolDeltas || value[name] !== undefined) && !strings(value[name])) fail(name);
	const queues = {
		steering: undefined,
		followUp: undefined,
		nextTurn: "custom",
		pendingCustom: "custom",
		pendingBash: "bashExecution",
	} as const;
	for (const [name, role] of Object.entries(queues)) list(value[name], name, (item, at) => message(item, at, role));
	if (
		!strings(value.defaultToolModifiers) ||
		!value.defaultToolModifiers.every(isToolModifier) ||
		getToolListError(value.defaultToolModifiers)
	)
		fail("defaultToolModifiers");
	for (const name of ["steeringMode", "followUpMode"])
		if (!["all", "one-at-a-time"].includes(String(value[name]))) fail(name);
	const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
	if (!levels.includes(String(value.thinkingLevel))) fail("thinkingLevel");
	if (value.persistent !== undefined && typeof value.persistent !== "boolean") fail("persistent");
	if (typeof value.usesDefaultTools !== "boolean") fail("usesDefaultTools");
	const model = (item: unknown, path: string): void => {
		if (!record(item)) fail(path);
		fields(item, path, "string", "provider", "id");
		if (item.thinkingLevel !== undefined && !levels.includes(String(item.thinkingLevel)))
			fail(`${path}.thinkingLevel`);
	};
	if (value.model !== undefined) model(value.model, "model");
	list(value.scopedModels, "scopedModels", model);
	if (!record(value.settings)) fail("settings");
	prompt(value.prompt, "prompt");
	if (value.runPrompt !== undefined) prompt(value.runPrompt, "runPrompt");
	if (!record(value.settingsLayers)) fail("settingsLayers");
	for (const name of ["global", "project"]) if (!record(value.settingsLayers[name])) fail(`settingsLayers.${name}`);
	if (value.settingsLayers.overrides !== undefined && !record(value.settingsLayers.overrides)) {
		fail("settingsLayers.overrides");
	}
	list(value.flags, "flags", (item, at) => {
		if (!Array.isArray(item) || item.length !== 2) fail(at);
		if (typeof item[0] !== "string") fail(`${at}[0]`);
		if (!["boolean", "string"].includes(typeof item[1])) fail(`${at}[1]`);
	});
	if (value.mode !== undefined) {
		if (!record(value.mode)) fail("mode");
		fields(value.mode, "mode", "string", "kind");
		if (value.mode.data === undefined) fail("mode.data");
	}
	const launch = value.launch;
	if (launch !== undefined) {
		if (!record(launch)) fail("launch");
		if (typeof launch.agentDir !== "string" || !isAbsolute(launch.agentDir)) fail("launch.agentDir");
		for (const name of ["extensions", "skills", "prompts", "themes"])
			if (!strings(launch[name])) fail(`launch.${name}`);
		optionalFields(
			launch,
			"launch",
			"boolean",
			"noExtensions",
			"noSkills",
			"noPromptTemplates",
			"noThemes",
			"noContextFiles",
			"trustProject",
			"offline",
		);
		optionalFields(launch, "launch", "string", "systemPrompt");
		for (const name of ["disabledBuiltinExtensions", "appendSystemPrompt"])
			if (launch[name] !== undefined && !strings(launch[name])) fail(`launch.${name}`);
	}
	return value as unknown as WorkingSession;
}

function sameJournalEntry(actual: FileEntry, expected: SessionEntry): boolean {
	if (!actual || typeof actual !== "object" || actual.type === "session") return false;
	const actualDeferred = hasDeferredJournalImages(actual);
	const expectedDeferred = hasDeferredJournalImages(expected);
	if (actualDeferred && expectedDeferred) {
		return sameJournalEntryJson(actual, expected) && sameDeferredJournalImages(actual, expected);
	}
	if (actualDeferred) {
		try {
			return sameJournalEntryJson(materializeJournalEntry(actual), expected);
		} catch {
			return false;
		}
	}
	if (expectedDeferred) {
		try {
			return sameJournalEntryJson(actual, materializeJournalEntry(expected));
		} catch {
			return false;
		}
	}
	return sameJournalEntryJson(actual, expected);
}

/**
 * Attest a flushed journal file against the owning manager's header and entries without materializing
 * historical media strings, rejecting concurrent external appends before writing the snapshot.
 */
export function attestWorkingSessionJournal(
	path: string,
	header: SessionHeader,
	entries: readonly SessionEntry[],
	blobStore = resolveJournalBlobStore(path),
): WorkingSessionJournal {
	const failJournal = (): never => {
		throw new Error("Native working session journal differs from saved state; refusing to overwrite it");
	};
	const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
	const entriesDecoder = new JournalEntryDecoder();
	const idsHash = createHash("sha256");
	let sum = 0;
	let bytes = 0;
	let sawHeader = false;
	let index = 0;
	visitJournalLines(
		path,
		blobStore,
		(lineBytes, offset, journal) => {
			if (!sawHeader) {
				const raw = decoder.decode(lineBytes);
				const line = offset === 0 ? raw.replace(/^\uFEFF/, "") : raw;
				if (!line.trim()) return;
				let parsedHeader: unknown;
				try {
					parsedHeader = JSON.parse(line);
				} catch (error) {
					if (error instanceof SyntaxError) failJournal();
					throw error;
				}
				if (!sameJournalJson(parsedHeader, header)) failJournal();
				idsHash.update(`${header.id}\n`);
				sawHeader = true;
				return;
			}
			let parsed: FileEntry | undefined;
			try {
				parsed = parseDeferredJournalLine(lineBytes, offset, journal, (slice) => decoder.decode(slice));
			} catch (error) {
				if (error instanceof SyntaxError) failJournal();
				throw error;
			}
			if (parsed === undefined) return;
			if (index >= entries.length) failJournal();
			const expected = entries[index]!;
			if (!sameJournalEntry(entriesDecoder.hydrate(parsed), expected)) failJournal();
			idsHash.update(`${expected.id}\n`);
			index++;
		},
		(chunk) => {
			bytes += chunk.length;
			sum = crc32(chunk, sum);
		},
	);
	if (!sawHeader || index !== entries.length) failJournal();
	return {
		bytes,
		crc32: sum,
		entryCount: entries.length,
		entryIdsSha256: idsHash.digest("hex"),
	};
}

/** An owned JSON snapshot; executable or lossy values cannot become persistence evidence. */
export function copyWorkingSession(value: unknown): WorkingSession {
	return validateWorkingSession(copyJson(value, { omitUndefinedProperties: true }));
}

/** Validate the complete snapshot, then detach only the memory retained by AgentSession. */
export function copyWorkingSessionMemory(value: unknown) {
	// Proxies need the existing descriptor copy before schema reads.
	const plain = isJsonValue(value, {
		omitUndefinedProperties: true,
		validateContainer: (container) => !types.isProxy(container),
	});
	const state = plain ? validateWorkingSession(value) : copyWorkingSession(value);
	const memory = {
		steering: state.steering,
		followUp: state.followUp,
		steeringMode: state.steeringMode,
		followUpMode: state.followUpMode,
		steeringText: state.steeringText,
		followUpText: state.followUpText,
		nextTurn: state.nextTurn,
		pendingCustom: state.pendingCustom,
		pendingBash: state.pendingBash,
		usesDefaultTools: state.usesDefaultTools,
		defaultToolModifiers: state.defaultToolModifiers,
		allowedTools: state.allowedTools,
		excludedTools: state.excludedTools,
		activeTools: state.activeTools,
		pendingTools: state.pendingTools,
		activatedTools: state.activatedTools,
		deactivatedTools: state.deactivatedTools,
		prompt: state.prompt,
		runPrompt: state.runPrompt,
		flags: state.flags,
		launch: state.launch,
		mode: state.mode,
	};
	return plain ? (copyJson(memory, { omitUndefinedProperties: true }) as unknown as typeof memory) : memory;
}

const verifiedJournalFiles = new WeakMap<WorkingSession, { dev: bigint; ino: bigint; size: bigint }>();

/** Parsed trees are already private; reject non-finite JSON numbers without cloning them again. */
export function parseWorkingSession(text: string): WorkingSession {
	const value: unknown = JSON.parse(text);
	if (!isJsonValue(value)) throw new TypeError("Value contains a non-finite number and is not strict JSON");
	const state = validateWorkingSession(value, true);
	if (state.journal) hydrateJournalWorkingSession(state);
	return state;
}

export function readWorkingSession(path: string): WorkingSession {
	// The parser constructs private JSON containers and rejects surviving non-finite numbers.
	const state = validateWorkingSession(readJsonFileSync(path), true);
	if (state.journal) hydrateJournalWorkingSession(state);
	return state;
}

/** Read-only admission must precede services, discovery and extension factories. */
export function resolveWorkingSession(input: WorkingSession | string | undefined): WorkingSession | undefined {
	if (input === undefined) return undefined;
	if (typeof input === "string") {
		const state = readWorkingSession(input);
		if (!state.journal) assertWorkingSessionJournal(state);
		return state;
	}
	const state = copyWorkingSession(input);
	assertWorkingSessionJournal(state);
	return state;
}

/** Trusted preparation hint, not journal admission or a proof of arbitrary host memory. */
export function workingSessionResourcesMatch(
	state: WorkingSession,
	prepared: Pick<WorkingSession, "cwd" | "launch" | "settings" | "settingsLayers" | "flags"> | undefined,
): boolean {
	if (!prepared) return false;
	const policy = ({
		cwd,
		launch,
		settings,
		settingsLayers,
		flags,
	}: Pick<WorkingSession, "cwd" | "launch" | "settings" | "settingsLayers" | "flags">) => ({
		cwd: resolvePath(cwd),
		launch,
		settings,
		settingsLayers,
		flags,
	});
	return isDeepStrictEqual(policy(state), policy(prepared));
}

export function writeWorkingSession(path: string, state: WorkingSession): void {
	assertPrivateFilePath(path);
	const saved = copyWorkingSession(state);
	const serialized = saved.journal ? (({ entries: _entries, ...rest }) => rest)(saved) : saved;
	atomicWriteFileSync(path, (fd) => {
		let pending = "";
		for (const chunk of jsonChunks(serialized)) {
			pending += chunk;
			if (pending.length >= 64 * 1024) {
				writeFileSync(fd, pending);
				pending = "";
			}
		}
		writeFileSync(fd, `${pending}\n`);
	});
}

const journalPreviews = new WeakMap<SessionEntry, SessionEntry>();

function resolveWorkingSessionBlobStore(state: WorkingSession, sessionFile: string) {
	// SDK snapshots may not carry CLI launch settings. Their default session directory
	// still identifies the agent directory, even when the journal is in agent-runs/.
	const defaultDir = state.usesDefaultSessionDir === true;
	const agentDir = state.launch?.agentDir ?? (defaultDir ? dirname(dirname(state.sessionDir)) : undefined);
	return resolveJournalBlobStore(sessionFile, agentDir, defaultDir ? undefined : state.sessionDir);
}

function hydrateJournalWorkingSession(state: WorkingSession): void {
	const expectedJournal = state.journal;
	if (!expectedJournal) return;
	const failJournal = (): never => {
		throw new Error("Native working session journal differs from saved state; refusing to overwrite it");
	};
	if (!state.sessionFile || !existsSync(state.sessionFile)) {
		throw new Error("Native working session journal is missing; refusing to restore incomplete state");
	}
	const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
	const entriesDecoder = new JournalEntryDecoder();
	const idsHash = createHash("sha256");
	let sum = 0;
	let totalBytes = 0;
	let sawHeader = false;
	const ids = new Set<string>();
	const entries: SessionEntry[] = [];
	const descriptor = visitJournalLines(
		state.sessionFile,
		resolveWorkingSessionBlobStore(state, state.sessionFile),
		(bytes, offset, journal) => {
			if (!sawHeader) {
				const raw = decoder.decode(bytes);
				const line = offset === 0 ? raw.replace(/^\uFEFF/, "") : raw;
				if (!line.trim()) return;
				if (!sameJournalJson(JSON.parse(line), state.header)) failJournal();
				idsHash.update(`${state.header.id}\n`);
				sawHeader = true;
				return;
			}
			const entry = parseDeferredJournalLine(bytes, offset, journal, (slice) => decoder.decode(slice));
			if (entry === undefined) return;
			const parsed = entriesDecoder.hydrate(entry);
			if (parsed && typeof parsed === "object" && parsed.type === "session") {
				fail(`entries[${entries.length}].type`);
			}
			if (!isJsonValue(parsed)) normalizeJournalNumbersInPlace(parsed);
			validateWorkingSessionEntry(parsed, `entries[${entries.length}]`, ids);
			entries.push(parsed);
			idsHash.update(`${parsed.id}\n`);
		},
		(chunk) => {
			totalBytes += chunk.length;
			sum = crc32(chunk, sum);
		},
	);
	if (
		!sawHeader ||
		totalBytes !== expectedJournal.bytes ||
		sum !== expectedJournal.crc32 ||
		entries.length !== expectedJournal.entryCount ||
		idsHash.digest("hex") !== expectedJournal.entryIdsSha256
	) {
		failJournal();
	}
	if (state.leafId !== null && !ids.has(state.leafId)) fail("leafId");
	state.entries = entries;
	verifiedJournalFiles.set(state, { dev: descriptor.dev, ino: descriptor.ino, size: descriptor.size });
}

function assertWorkingSessionJournal(state: WorkingSession): void {
	if (state.journal) {
		hydrateJournalWorkingSession(state);
		return;
	}
	if (state.sessionFile && existsSync(state.sessionFile)) {
		const failJournal = (): never => {
			throw new Error("Native working session journal differs from saved state; refusing to overwrite it");
		};
		let index = 0;
		const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
		const entriesDecoder = new JournalEntryDecoder();
		const descriptor = visitJournalLines(
			state.sessionFile,
			resolveWorkingSessionBlobStore(state, state.sessionFile),
			(bytes, offset, journal) => {
				if (index === 0) {
					const line = decoder.decode(bytes);
					if (!line.trim()) return;
					const header: unknown = JSON.parse(offset === 0 ? line.replace(/^\uFEFF/, "") : line);
					if (!sameJournalJson(header, state.header)) failJournal();
				} else {
					const entry = parseDeferredJournalLine(bytes, offset, journal, (slice) => decoder.decode(slice));
					if (entry === undefined) return;
					const expected = state.entries[index - 1];
					const parsed = entriesDecoder.hydrate(entry);
					if (!expected || !sameJournalEntry(parsed, expected)) failJournal();
					if (parsed.type !== "session") {
						const preview = deferAttestedJournalImages(expected, parsed);
						if (preview !== expected) journalPreviews.set(expected, preview);
					}
				}
				index++;
			},
		);
		if (index !== state.entries.length + 1) failJournal();
		verifiedJournalFiles.set(state, { dev: descriptor.dev, ino: descriptor.ino, size: descriptor.size });
	}
}

/** Recheck the live journal immediately before the native manager can materialize it. */
export function openWorkingSession(state: WorkingSession, agentDir?: string): SessionManager {
	const saved = copyWorkingSession(state);
	assertWorkingSessionJournal(saved);
	return openAdmittedWorkingSession(saved, agentDir);
}

/** Internal startup path: the caller owns the snapshot and has already compared its journal. */
export function openAdmittedWorkingSession(saved: WorkingSession, agentDir?: string): SessionManager {
	const effectiveAgentDir = agentDir ?? (process.env[ENV_AGENT_DIR] ? undefined : saved.launch?.agentDir);
	return SessionManager.fromWorkingSession(
		saved.cwd,
		saved.usesDefaultSessionDir ? undefined : saved.sessionDir,
		saved.sessionFile,
		[saved.header, ...saved.entries.map((entry) => journalPreviews.get(entry) ?? entry)],
		saved.leafId,
		effectiveAgentDir,
		verifiedJournalFiles.get(saved),
	);
}

/** One granted save. Invalidation makes the snapshot unusable but keeps it reserved until release. */
class WorkingSessionReservation {
	private readonly releaseBarrier = Promise.withResolvers<void>();
	readonly released = this.releaseBarrier.promise;
	private readonly lifetime = new AbortController();
	/** Ends on release, including preparation failure or connection loss. */
	readonly signal: AbortSignal = this.lifetime.signal;
	private readonly invalidation = new AbortController();
	/** Aborted once the cut is unusable; the reservation stays held until release. */
	readonly invalidated: AbortSignal = this.invalidation.signal;
	private phase: "preparing" | "appending" | "prepared" | "released" = "preparing";
	private readonly onInvalidate: ((reason: string) => void) | undefined;
	private readonly onRelease: () => void;

	constructor(onInvalidate: ((reason: string) => void) | undefined, onRelease: () => void) {
		this.onInvalidate = onInvalidate;
		this.onRelease = onRelease;
	}

	get appending(): boolean {
		return this.phase === "appending";
	}

	invalidate(reason: string): void {
		if (this.invalidated.aborted) return;
		// The filesystem guard must change before an incompatible admission returns.
		this.onInvalidate?.(reason);
		this.invalidation.abort(new Error(reason));
	}

	/** Run one save-hook journal append; the writer expires when preparation ends or on release. */
	append<T>(action: () => T): T {
		if (this.phase !== "preparing") throw new Error("Working session save writer expired");
		this.phase = "appending";
		try {
			return action();
		} finally {
			this.phase = "preparing";
		}
	}

	endPreparation(): void {
		if (this.phase === "preparing") this.phase = "prepared";
	}

	assertHeld(): void {
		if (this.phase === "released") throw new Error("Native working session released");
		this.invalidated.throwIfAborted();
	}

	/** Free the gate before abort listeners resume native work. */
	async release(): Promise<void> {
		if (this.phase === "released") return;
		this.phase = "released";
		this.releaseBarrier.resolve();
		this.onRelease();
		this.lifetime.abort();
	}
}

/** One owner across a runtime's outgoing and incoming sessions. Competing commands never wait. */
export class SessionLifecycle {
	private owner?: { key: symbol; change?: PromiseWithResolvers<void> & { retiring: ExtensionRunner } };
	private readonly exit = new AbortController();
	readonly exitSignal = this.exit.signal;
	private disposing = false;
	readonly isCurrent?: (gate: WorkingSessionGate) => boolean;

	constructor(isCurrent?: (gate: WorkingSessionGate) => boolean) {
		this.isCurrent = isCurrent;
	}

	get exiting(): boolean {
		return this.exitSignal.aborted;
	}

	get available(): boolean {
		return !this.exiting && !this.owner;
	}

	acquire(): { key: symbol; release(): void } | undefined {
		if (!this.available) return undefined;
		const key = Symbol();
		this.owner = { key };
		return {
			key,
			release: () => {
				if (this.owner?.key !== key) return;
				this.finishChange();
				this.owner = undefined;
			},
		};
	}

	/** Quit only waits from retirement until the incoming runner has its bindings. */
	async beginChange(retiring: ExtensionRunner, settle: () => Promise<void>): Promise<void> {
		// Close admission synchronously, before any dialog or abort continuation can submit work.
		retiring.cancelPendingUI();
		await raceWithAbortSignal(settle(), this.exitSignal);
		this.exitSignal.throwIfAborted();
		this.owner!.change = { retiring, ...Promise.withResolvers<void>() };
	}

	/** Rebinding the retiring runner during its own shutdown cannot release the incoming runner's wait. */
	finishChange(bound?: ExtensionRunner): void {
		if (!this.owner?.change || this.owner.change.retiring === bound) return;
		this.owner.change.resolve();
		this.owner.change = undefined;
	}

	owns(key: symbol): boolean {
		return !this.exiting && this.owner?.key === key;
	}

	close(): void {
		this.exit.abort();
	}

	/** Close admission immediately and join any change to the session or runner being disposed. */
	beginDisposal(): { pending?: Promise<void> } | undefined {
		if (this.disposing) return undefined;
		this.disposing = true;
		this.close();
		return { pending: this.owner?.change?.promise };
	}
}

type SessionActivity = { foreground: boolean };

// Node copies every AsyncLocalStorage key into new async frames. Share one immutable
// stack; each gate's active set selects its own frames without retaining the gate.
const activityStack = new AsyncLocalStorage<readonly SessionActivity[]>();

/** Single native admission gate; no sleep policy or polling. */
export class WorkingSessionGate {
	private readonly activity = new Set<SessionActivity>();
	private held?: WorkingSessionReservation;
	onIdle?: () => void;
	lifecycle = new SessionLifecycle();

	get inActivity(): boolean {
		return activityStack.getStore()?.some((activity) => this.activity.has(activity)) ?? false;
	}
	get busy(): boolean {
		return [...this.activity].some((activity) => !activity.foreground);
	}
	get reserved(): boolean {
		return this.held !== undefined;
	}
	get reservation(): WorkingSessionReservation | undefined {
		return this.held;
	}

	beforeMutation = (): void => {
		if (!this.held || this.held.appending) return;
		this.invalidate("Native input or mutation during save");
		throw new Error("Native working session is reserved for saving; retry after release");
	};

	/** Check the runner that received the input, even if reload installed another during preflight. */
	admitTurn(runner: ExtensionRunner): void {
		if (this.lifecycle.exiting) throw new Error("Native runtime is exiting; new turns are not admitted");
		if (runner.isRetiring) throw new Error("Session is changing; new turns and compaction are not admitted");
	}

	/** Only the host that acquired admission can pass its key to a nested core operation. */
	async runTransition<T, R>(action: (key: symbol) => Promise<T>, declined: () => R, key?: symbol): Promise<T | R> {
		if (key !== undefined) return this.lifecycle.owns(key) ? action(key) : declined();
		const owner = this.lifecycle.acquire();
		if (!owner) return declined();
		try {
			return await this.run(() => action(owner.key));
		} catch (error) {
			if (this.lifecycle.exiting && error === this.lifecycle.exitSignal.reason) return declined();
			throw error;
		} finally {
			owner.release();
		}
	}

	/** Exclude the calling command or handler, but not concurrent work such as compaction startup. */
	tryBeginShutdown(): boolean {
		const lifecycle = this.lifecycle;
		if (!lifecycle.available || this.held || !lifecycle.isCurrent?.(this)) return false;
		const caller = activityStack.getStore();
		for (const activity of this.activity) {
			if (!caller?.includes(activity)) return false;
		}
		this.closeTurnAdmission();
		return true;
	}

	/** Prevent new turns before teardown starts without blocking shutdown persistence. */
	closeTurnAdmission(): void {
		this.lifecycle.close();
	}

	invalidate(reason: string): void {
		this.held?.invalidate(reason);
	}

	/** Reserve the session for one save; only the reservation's own release ends it. */
	reserve(onInvalidate?: (reason: string) => void): WorkingSessionReservation {
		if (this.held) throw new Error("Native working session already reserved");
		this.held = new WorkingSessionReservation(onInvalidate, () => {
			this.held = undefined;
			this.onIdle?.();
		});
		return this.held;
	}

	async waitForRelease(): Promise<void> {
		await this.held?.released;
	}

	/** A lifetime ends only the activity's ownership of this gate, never the action or its result. */
	async run<T>(action: () => Promise<T>, lifetime?: AbortSignal): Promise<T> {
		this.beforeMutation();
		if (lifetime?.aborted) return action();
		const activity = { foreground: false };
		this.activity.add(activity);
		const finish = () => {
			if (this.activity.delete(activity)) this.onIdle?.();
		};
		const listener = lifetime && addAbortListener(lifetime, finish);
		try {
			return await activityStack.run([...(activityStack.getStore() ?? []), activity], action);
		} finally {
			listener?.[Symbol.dispose]();
			finish();
		}
	}

	/** Public notification listeners keep their synchronous dispatch semantics. */
	callback(action: () => unknown): void {
		this.beforeMutation();
		const activity = { foreground: false };
		this.activity.add(activity);
		const finish = () => {
			this.activity.delete(activity);
			queueMicrotask(() => this.onIdle?.());
		};
		try {
			const result = activityStack.run([...(activityStack.getStore() ?? []), activity], action);
			if (result instanceof Promise) void result.finally(finish);
			else finish();
		} catch (error) {
			finish();
			throw error;
		}
	}

	foreground(): () => void {
		const activities = activityStack.getStore()?.filter((activity) => this.activity.has(activity)) ?? [];
		const previous = activities.map((activity) => activity.foreground);
		for (const activity of activities) activity.foreground = true;
		return () => {
			activities.forEach((activity, index) => {
				activity.foreground = previous[index]!;
			});
		};
	}

	/**
	 * Quit joins the run and excludes only its own caller, never independently admitted work.
	 * It closes turn admission for good, so shutdown handlers cannot start work that capture must refuse.
	 */
	async finalExit<T>(action: () => Promise<T>): Promise<T> {
		this.closeTurnAdmission();
		const restore = this.foreground();
		try {
			const others = activityStack.getStore()?.filter((activity) => !this.activity.has(activity)) ?? [];
			return await activityStack.run(others, action);
		} finally {
			restore();
		}
	}
}
