import { isAbsolute } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { isDocumentAttachment, isVideoContent, type Message } from "@earendil-works/pi-ai";
import { isMessageOrigin } from "@earendil-works/pi-ai/utils/message-origin";
import { isMediaContent } from "./prompt-attachments.ts";
import { assertValidSessionId } from "./session-manager.ts";
import { getToolListError, isToolModifier } from "./tool-modifiers.ts";

export type JsonRecord = Record<string, unknown>;
type Check = (value: JsonRecord, path: string) => void;
type EntryCheck = (entry: JsonRecord, at: string, ids: Set<string>) => void;
type FieldType = "string" | "number" | "boolean";

const THINKING_LEVELS: ReadonlySet<string> = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const REQUIRED_MEMORY_LISTS = ["activeTools", "pendingTools", "steeringText", "followUpText"] as const;
const OPTIONAL_MEMORY_LISTS = ["allowedTools", "excludedTools"] as const;
const TOOL_DELTA_LISTS = ["activatedTools", "deactivatedTools"] as const;
const LAUNCH_REQUIRED_LISTS = ["extensions", "skills", "prompts", "themes"] as const;
const LAUNCH_OPTIONAL_LISTS = ["disabledBuiltinExtensions", "appendSystemPrompt"] as const;
const PROMPT_REQUIRED_LISTS = ["selectedTools", "hiddenTools", "promptGuidelines"] as const;
const QUEUE_ROLES: ReadonlyArray<readonly [string, AgentMessage["role"] | undefined]> = [
	["steering", undefined],
	["followUp", undefined],
	["nextTurn", "custom"],
	["pendingCustom", "custom"],
	["pendingBash", "bashExecution"],
];

export function isRecord(value: unknown): value is JsonRecord {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((item: unknown) => typeof item === "string");
}

function isSafeNonNegativeInteger(value: unknown): boolean {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isUint32(value: unknown): boolean {
	return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
}

/** Every rejection names the field that failed, such as `entries[12].message.content[0].type`. */
export function fail(path: string): never {
	throw new Error(`Invalid native working session at ${path}`);
}

/** Fail at the first of `keys` whose value is not of `type`. */
function fields(value: JsonRecord, path: string, type: FieldType, ...keys: string[]): void {
	for (const key of keys) {
		if (typeof value[key] !== type) {
			fail(`${path}.${key}`);
		}
	}
}

/** As `fields`, for keys that may be absent. */
function optionalFields(value: JsonRecord, path: string, type: FieldType, ...keys: string[]): void {
	for (const key of keys) {
		if (value[key] !== undefined && typeof value[key] !== type) {
			fail(`${path}.${key}`);
		}
	}
}

function optionalOrigin(value: unknown, path: string): void {
	if (value !== undefined && !isMessageOrigin(value)) {
		fail(path);
	}
}

function assertStringLists(value: JsonRecord, prefix: string, keys: readonly string[]): void {
	for (const key of keys) {
		if (!isStringArray(value[key])) {
			fail(prefix.length > 0 ? `${prefix}.${key}` : key);
		}
	}
}

function assertOptionalStringLists(value: JsonRecord, prefix: string, keys: readonly string[]): void {
	for (const key of keys) {
		if (value[key] !== undefined && !isStringArray(value[key])) {
			fail(prefix.length > 0 ? `${prefix}.${key}` : key);
		}
	}
}

/** Fail unless `value` is an array whose items all pass `item`. */
function assertList(
	value: unknown,
	path: string,
	item: (value: unknown, path: string) => void,
): asserts value is unknown[] {
	if (!Array.isArray(value)) {
		fail(path);
	}
	for (let index = 0; index < value.length; index++) {
		item(value[index], `${path}[${index}]`);
	}
}

// Keyed by pi-ai's content block types: a block type added there fails the build until it has a check here.
const contentBlocks: Record<Exclude<Message["content"], string>[number]["type"], Check> = {
	text: (part, path) => fields(part, path, "string", "text"),
	image: (part, path) => fields(part, path, "string", "data", "mimeType"),
	audio: (part, path) => fields(part, path, "string", "data", "mimeType"),
	video: (part, path) => {
		if (!isVideoContent(part)) {
			fail(path);
		}
	},
	document: (part, path) => {
		if (!isDocumentAttachment(part)) {
			fail(path);
		}
	},
	thinking: (part, path) => fields(part, path, "string", "thinking"),
	toolCall: (part, path) => {
		fields(part, path, "string", "id", "name");
		if (!isRecord(part.arguments)) {
			fail(`${path}.arguments`);
		}
	},
};

const contentBlockChecks = new Map<string, Check>(Object.entries(contentBlocks));

function block(value: unknown, path: string): void {
	if (!isRecord(value)) {
		fail(path);
	}
	const check = typeof value.type === "string" ? contentBlockChecks.get(value.type) : undefined;
	if (!check) {
		fail(`${path}.type`);
	}
	check(value, path);
}

function content(value: unknown, path: string): void {
	if (typeof value !== "string") {
		assertList(value, path, block);
	}
}

// Keyed by every role this build declares, pi-ai's and Pi's own: a role added to either fails the build until it
// has a check here.
const messageRoles: Record<AgentMessage["role"], Check> = {
	user: (value, path) => {
		content(value.content, `${path}.content`);
		optionalOrigin(value.origin, `${path}.origin`);
	},
	system: (value, path) => content(value.content, `${path}.content`),
	assistant: (value, path) => {
		assertList(value.content, `${path}.content`, block);
		fields(value, path, "string", "api", "provider", "model", "stopReason");
		if (!isRecord(value.usage)) {
			fail(`${path}.usage`);
		}
	},
	toolResult: (value, path) => {
		assertList(value.content, `${path}.content`, block);
		fields(value, path, "string", "toolCallId", "toolName");
		fields(value, path, "boolean", "isError");
	},
	custom: (value, path) => {
		fields(value, path, "string", "customType");
		fields(value, path, "boolean", "display");
		content(value.content, `${path}.content`);
		optionalOrigin(value.origin, `${path}.origin`);
	},
	bashExecution: (value, path) => {
		fields(value, path, "string", "command", "output");
		fields(value, path, "boolean", "cancelled", "truncated");
		optionalFields(value, path, "number", "exitCode");
	},
	branchSummary: (value, path) => {
		fields(value, path, "string", "summary");
		if (value.fromId !== null && typeof value.fromId !== "string") {
			fail(`${path}.fromId`);
		}
	},
	compactionSummary: (value, path) => {
		fields(value, path, "string", "summary");
		fields(value, path, "number", "tokensBefore");
	},
};

const messageRoleChecks = new Map<string, Check>(Object.entries(messageRoles));

/** A message; `role`, when given, is the only role admitted. */
function message(value: unknown, path: string, role?: AgentMessage["role"]): void {
	if (!isRecord(value)) {
		fail(path);
	}
	if (typeof value.role !== "string" || value.role.length === 0 || (role !== undefined && value.role !== role)) {
		fail(`${path}.role`);
	}
	// AgentMessage is declaration-merged; extension roles own their JSON payload schema.
	const check = messageRoleChecks.get(value.role);
	if (!check) {
		return;
	}
	fields(value, path, "number", "timestamp");
	check(value, path);
}

function validateDictionary(value: JsonRecord, path: string, key: string, item: (value: unknown) => boolean): void {
	const entries = value[key];
	if (!isRecord(entries)) {
		fail(`${path}.${key}`);
	}
	for (const [name, entry] of Object.entries(entries)) {
		if (entry !== undefined && !item(entry)) {
			fail(`${path}.${key}.${name}`);
		}
	}
}

function validatePromptHostAndModel(value: JsonRecord, path: string): void {
	if (value.host !== undefined) {
		if (!isRecord(value.host)) {
			fail(`${path}.host`);
		}
		fields(value.host, `${path}.host`, "string", "platform", "release", "arch", "nodeVersion");
		optionalFields(value.host, `${path}.host`, "string", "shell");
	}
	if (value.model !== undefined) {
		if (!isRecord(value.model)) {
			fail(`${path}.model`);
		}
		fields(value.model, `${path}.model`, "string", "id", "name", "provider");
	}
}

function validateContextFile(file: unknown, at: string): void {
	if (!isRecord(file)) {
		fail(at);
	}
	fields(file, at, "string", "path", "content");
}

function validateSkill(skill: unknown, at: string): void {
	if (!isRecord(skill)) {
		fail(at);
	}
	fields(skill, at, "string", "name", "description", "filePath", "baseDir");
	if (!isRecord(skill.sourceInfo)) {
		fail(`${at}.sourceInfo`);
	}
	fields(skill, at, "boolean", "disableModelInvocation");
}

function prompt(value: unknown, path: string): void {
	if (!isRecord(value)) {
		fail(path);
	}
	if (typeof value.cwd !== "string" || !isAbsolute(value.cwd)) {
		fail(`${path}.cwd`);
	}
	validatePromptHostAndModel(value, path);
	optionalFields(value, path, "string", "customPrompt", "forceSystemPrompt");
	fields(value, path, "string", "appendSystemPrompt");
	assertStringLists(value, path, PROMPT_REQUIRED_LISTS);
	validateDictionary(value, path, "toolSnippets", (item) => typeof item === "string");
	validateDictionary(value, path, "sections", (item) => typeof item === "string");
	validateDictionary(value, path, "toolGuidelines", isStringArray);
	assertList(value.contextFiles, `${path}.contextFiles`, validateContextFile);
	assertList(value.skills, `${path}.skills`, validateSkill);
}

function validateCompactionEntry(entry: JsonRecord, at: string, ids: Set<string>): void {
	fields(entry, at, "string", "summary");
	if (
		typeof entry.firstKeptEntryId !== "string" ||
		(entry.firstKeptEntryId !== entry.id && !ids.has(entry.firstKeptEntryId))
	) {
		fail(`${at}.firstKeptEntryId`);
	}
	fields(entry, at, "number", "tokensBefore");
	if (entry.systemMessage !== undefined) {
		message(entry.systemMessage, `${at}.systemMessage`, "system");
	}
	if (entry.toolUpdate !== undefined) {
		message(entry.toolUpdate, `${at}.toolUpdate`, "system");
	}
}

function validateContextEditEntry(entry: JsonRecord, at: string, ids: Set<string>): void {
	if (typeof entry.targetId !== "string" || !ids.has(entry.targetId)) {
		fail(`${at}.targetId`);
	}
	if (entry.replacement !== null) {
		if (!isRecord(entry.replacement)) {
			fail(`${at}.replacement`);
		}
		content(entry.replacement.content, `${at}.replacement.content`);
	}
}

// Other types, such as pre-1.0 fork `context_window` boundaries, round-trip as opaque journal records
// because the session loader keeps them; the restored journal must still match the file byte for byte.
const entryChecks = new Map<string, EntryCheck>([
	["message", (entry, at) => message(entry.message, `${at}.message`)],
	["thinking_level_change", (entry, at) => fields(entry, at, "string", "thinkingLevel")],
	["model_change", (entry, at) => fields(entry, at, "string", "provider", "modelId")],
	[
		"usage",
		(entry, at) => {
			fields(entry, at, "string", "kind", "provider", "model");
			if (!isRecord(entry.usage)) {
				fail(`${at}.usage`);
			}
		},
	],
	["compaction", validateCompactionEntry],
	// Provenance may name "root" or an abandoned path omitted by createBranchedSession().
	["branch_summary", (entry, at) => fields(entry, at, "string", "summary", "fromId")],
	["custom", (entry, at) => fields(entry, at, "string", "customType")],
	[
		"label",
		(entry, at, ids) => {
			if (typeof entry.targetId !== "string" || !ids.has(entry.targetId)) {
				fail(`${at}.targetId`);
			}
			optionalFields(entry, at, "string", "label");
		},
	],
	["session_info", (entry, at) => optionalFields(entry, at, "string", "name")],
	[
		"custom_message",
		(entry, at) => {
			fields(entry, at, "string", "customType");
			fields(entry, at, "boolean", "display");
			content(entry.content, `${at}.content`);
			optionalOrigin(entry.origin, `${at}.origin`);
		},
	],
	["context_edit", validateContextEditEntry],
]);

export function validateWorkingSessionEntry(entry: unknown, at: string, ids: Set<string>): void {
	if (!isRecord(entry)) {
		fail(at);
	}
	if (typeof entry.id !== "string" || entry.id.length === 0 || ids.has(entry.id)) {
		fail(`${at}.id`);
	}
	fields(entry, at, "string", "timestamp", "type");
	if (entry.parentId !== null && (typeof entry.parentId !== "string" || !ids.has(entry.parentId))) {
		fail(`${at}.parentId`);
	}
	const entryType = entry.type;
	if (typeof entryType === "string") {
		entryChecks.get(entryType)?.(entry, at, ids);
	}
	ids.add(entry.id);
}

function validateToolState(value: JsonRecord): void {
	if (typeof value.usesDefaultTools !== "boolean") {
		fail("usesDefaultTools");
	}
	assertStringLists(value, "", REQUIRED_MEMORY_LISTS);
	assertOptionalStringLists(value, "", OPTIONAL_MEMORY_LISTS);
	const needsToolDeltas = value.usesDefaultTools && value.allowedTools === undefined;
	if (needsToolDeltas) {
		assertStringLists(value, "", TOOL_DELTA_LISTS);
	} else {
		assertOptionalStringLists(value, "", TOOL_DELTA_LISTS);
	}
	if (
		!isStringArray(value.defaultToolModifiers) ||
		!value.defaultToolModifiers.every(isToolModifier) ||
		getToolListError(value.defaultToolModifiers) !== undefined
	) {
		fail("defaultToolModifiers");
	}
}

function validateFlag(item: unknown, at: string): void {
	if (!Array.isArray(item) || item.length !== 2) {
		fail(at);
	}
	if (typeof item[0] !== "string") {
		fail(`${at}[0]`);
	}
	if (typeof item[1] !== "boolean" && typeof item[1] !== "string") {
		fail(`${at}[1]`);
	}
}

function validateMode(mode: unknown): void {
	if (mode === undefined) {
		return;
	}
	if (!isRecord(mode)) {
		fail("mode");
	}
	fields(mode, "mode", "string", "kind");
	if (mode.data === undefined) {
		fail("mode.data");
	}
}

function validateLaunch(launch: unknown): void {
	if (launch === undefined) {
		return;
	}
	if (!isRecord(launch)) {
		fail("launch");
	}
	if (typeof launch.agentDir !== "string" || !isAbsolute(launch.agentDir)) {
		fail("launch.agentDir");
	}
	assertStringLists(launch, "launch", LAUNCH_REQUIRED_LISTS);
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
	assertOptionalStringLists(launch, "launch", LAUNCH_OPTIONAL_LISTS);
}

function validateCompactionAttachments(value: unknown, path: string): void {
	if (value !== undefined) {
		assertList(value, path, (part, at) => {
			if (!isMediaContent(part)) {
				fail(at);
			}
		});
	}
}

function validateCompactionUserInput(value: JsonRecord, path: string): void {
	fields(value, path, "string", "text");
	optionalFields(value, path, "boolean", "prepared", "queueOnly");
	const options = value.options;
	const at = `${path}.options`;
	if (!isRecord(options)) {
		fail(at);
	}
	if (options.streamingBehavior !== "steer" && options.streamingBehavior !== "followUp") {
		fail(`${at}.streamingBehavior`);
	}
	const source = options.source;
	if (source !== undefined && source !== "interactive" && source !== "rpc" && source !== "extension") {
		fail(`${at}.source`);
	}
	optionalOrigin(options.origin, `${at}.origin`);
	optionalFields(options, at, "boolean", "expandPromptTemplates");
	const command = options.command;
	if (command !== undefined) {
		if (!isRecord(command) || command.kind !== "expanded") {
			fail(`${at}.command`);
		}
		fields(command, `${at}.command`, "string", "text");
	}
	validateCompactionAttachments(options.attachments, `${at}.attachments`);
}

function validateCompactionInput(value: unknown, path: string): void {
	if (!isRecord(value)) {
		fail(path);
	}
	switch (value.kind) {
		case "user":
			validateCompactionUserInput(value, path);
			return;
		case "custom": {
			fields(value, path, "boolean", "followUp");
			const at = `${path}.payload`;
			const payload = value.payload;
			if (!isRecord(payload) || (payload.kind !== "draft" && payload.kind !== "prepared")) {
				fail(at);
			}
			const draft = payload.message;
			const messagePath = `${at}.message`;
			if (!isRecord(draft)) {
				fail(messagePath);
			}
			if (payload.kind === "prepared") {
				message(draft, messagePath, "custom");
			} else {
				messageRoles.custom(draft, messagePath);
			}
			optionalFields(draft, messagePath, "string", "followUpKey");
			return;
		}
		default:
			fail(`${path}.kind`);
	}
}

export function assertWorkingSessionMemoryShape(value: unknown): void {
	if (!isRecord(value)) {
		fail("(root)");
	}
	validateToolState(value);
	for (const [name, role] of QUEUE_ROLES) {
		assertList(value[name], name, (item, at) => message(item, at, role));
	}
	if (value.compactionInputs !== undefined) {
		assertList(value.compactionInputs, "compactionInputs", validateCompactionInput);
	}
	for (const name of ["steeringMode", "followUpMode"]) {
		const mode = value[name];
		if (typeof mode !== "string" || (mode !== "all" && mode !== "one-at-a-time")) {
			fail(name);
		}
	}
	prompt(value.prompt, "prompt");
	if (value.runPrompt !== undefined) {
		prompt(value.runPrompt, "runPrompt");
	}
	assertList(value.flags, "flags", validateFlag);
	validateMode(value.mode);
	validateLaunch(value.launch);
}

function assertAbsolutePath(value: unknown, path: string, allowEmpty = false): void {
	if (typeof value !== "string" || (!isAbsolute(value) && !(allowEmpty && value === ""))) {
		fail(path);
	}
}

function validateBoundaryAndSource(value: JsonRecord): void {
	if (value.version !== 1) {
		fail("version");
	}
	if (value.boundary !== "turn" && value.boundary !== "settled") {
		fail("boundary");
	}
	if (
		value.restartMessageSource !== undefined &&
		value.restartMessageSource !== "user" &&
		value.restartMessageSource !== "shell"
	) {
		fail("restartMessageSource");
	}
	optionalOrigin(value.restartMessageOrigin, "restartMessageOrigin");
}

function validateSessionMetadata(value: JsonRecord): void {
	validateBoundaryAndSource(value);
	assertAbsolutePath(value.cwd, "cwd");
	assertAbsolutePath(value.sessionDir, "sessionDir", true);
	if (value.usesDefaultSessionDir !== undefined && typeof value.usesDefaultSessionDir !== "boolean") {
		fail("usesDefaultSessionDir");
	}
	if (typeof value.createdAt !== "string") {
		fail("createdAt");
	}
	if (value.sessionFile !== undefined) {
		assertAbsolutePath(value.sessionFile, "sessionFile");
	}
}

function validateHeader(header: unknown): void {
	if (!isRecord(header)) {
		fail("header");
	}
	if (header.type !== "session") {
		fail("header.type");
	}
	if (header.version !== 3) {
		fail("header.version");
	}
	if (typeof header.id !== "string") {
		fail("header.id");
	}
	fields(header, "header", "string", "cwd", "timestamp");
	assertValidSessionId(header.id);
}

function validateJournalDigest(value: JsonRecord, wire: boolean): void {
	if (value.sessionFile === undefined) {
		fail("sessionFile");
	}
	const journal = value.journal;
	if (!isRecord(journal)) {
		fail("journal");
	}
	if (!isSafeNonNegativeInteger(journal.bytes)) {
		fail("journal.bytes");
	}
	if (!isUint32(journal.crc32)) {
		fail("journal.crc32");
	}
	if (!isSafeNonNegativeInteger(journal.entryCount)) {
		fail("journal.entryCount");
	}
	if (typeof journal.entryIdsSha256 !== "string" || !/^[a-f0-9]{64}$/.test(journal.entryIdsSha256)) {
		fail("journal.entryIdsSha256");
	}
	if (wire && value.entries !== undefined) {
		fail("entries");
	}
}

function validateLeafId(leafId: unknown, hasJournal: boolean, entryCount: number, ids: Set<string>): void {
	if (leafId === null) {
		return;
	}
	if (typeof leafId !== "string") {
		fail("leafId");
	}
	if (hasJournal && entryCount === 0) {
		if (leafId.length === 0) {
			fail("leafId");
		}
		return;
	}
	if (!ids.has(leafId)) {
		fail("leafId");
	}
}

function validateModelSelection(item: unknown, path: string): void {
	if (!isRecord(item)) {
		fail(path);
	}
	fields(item, path, "string", "provider", "id");
	if (item.thinkingLevel !== undefined) {
		const level = item.thinkingLevel;
		if (typeof level !== "string" || !THINKING_LEVELS.has(level)) {
			fail(`${path}.thinkingLevel`);
		}
	}
}

function validateSettingsLayers(layers: unknown): void {
	if (!isRecord(layers)) {
		fail("settingsLayers");
	}
	for (const name of ["global", "project"]) {
		if (!isRecord(layers[name])) {
			fail(`settingsLayers.${name}`);
		}
	}
	if (layers.overrides !== undefined && !isRecord(layers.overrides)) {
		fail("settingsLayers.overrides");
	}
}

function validateSessionOptions(value: JsonRecord): void {
	const thinkingLevel = value.thinkingLevel;
	if (typeof thinkingLevel !== "string" || !THINKING_LEVELS.has(thinkingLevel)) {
		fail("thinkingLevel");
	}
	if (value.persistent !== undefined && typeof value.persistent !== "boolean") {
		fail("persistent");
	}
	if (value.model !== undefined) {
		validateModelSelection(value.model, "model");
	}
	assertList(value.scopedModels, "scopedModels", validateModelSelection);
	if (!isRecord(value.settings)) {
		fail("settings");
	}
	validateSettingsLayers(value.settingsLayers);
}

export function assertWorkingSessionShape(value: unknown, wire = false): void {
	if (!isRecord(value)) {
		fail("(root)");
	}
	validateSessionMetadata(value);
	validateHeader(value.header);
	const hasJournal = value.journal !== undefined;
	if (hasJournal) {
		validateJournalDigest(value, wire);
	}
	const ids = new Set<string>();
	const entries = hasJournal && value.entries === undefined ? [] : value.entries;
	assertList(entries, "entries", (entry, at) => validateWorkingSessionEntry(entry, at, ids));
	validateLeafId(value.leafId, hasJournal, entries.length, ids);
	validateSessionOptions(value);
	assertWorkingSessionMemoryShape(value);
}
