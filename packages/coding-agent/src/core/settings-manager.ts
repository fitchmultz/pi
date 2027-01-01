import { isDeepStrictEqual } from "node:util";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Model } from "@earendil-works/pi-ai";
import type { ScrollViewScrollbar, TerminalCapabilities, WheelScrollLines } from "@earendil-works/pi-tui";
import { randomUUID } from "crypto";
import { existsSync, mkdirSync, readFileSync } from "fs";
import { dirname, join } from "path";
import { setTimeout as sleep } from "timers/promises";
import { CONFIG_DIR_NAME, getAgentDir } from "../config.ts";
import { atomicWriteFileSync } from "../utils/atomic-file.ts";
import { normalizePath, resolvePath } from "../utils/paths.ts";
import { sleepSync } from "../utils/sleep-sync.ts";
import { stripBom } from "../utils/text.ts";
import type { ToolExposure } from "./extensions/types.ts";
import { DEFAULT_HTTP_IDLE_TIMEOUT_MS, parseHttpIdleTimeoutMs } from "./http-dispatcher.ts";
import { findToolEntry, toolPatternRegExp } from "./mcp-servers.ts";
import { SETTINGS_DEFAULTS } from "./settings-defaults.ts";
import { SettingsPersistenceError } from "./settings-diagnostics.ts";
import { resolveSettingsDestination, tryAcquireSettingsLock } from "./settings-file-lock.ts";
import type {
	CacheWarmingMode,
	CompactionModelOverride,
	CompactView,
	DefaultProjectTrust,
	FullscreenExitOutput,
	MermaidRenderingMode,
	NoticeSettings,
	PackageSource,
	QuietStartup,
	SessionShareDestination,
	Settings,
	SkillExposure,
	ThinkingBudgetsSettings,
	TransportSetting,
	TuiMode,
	WarningSettings,
} from "./settings-schema.ts";
import { applyToolModifiers, DEFAULT_TOOL_NAMES, getToolListError, isToolModifier } from "./tool-modifiers.ts";

export type {
	BranchSummarySettings,
	CacheWarmingMode,
	CodemodeMode,
	CodemodeSettings,
	CompactionModelOverride,
	CompactionSettings,
	CompactView,
	DefaultProjectTrust,
	FullscreenExitOutput,
	ImageSettings,
	MarkdownSettings,
	MermaidRenderingMode,
	NoticeSettings,
	PackageSource,
	ProviderRetrySettings,
	QuietStartup,
	RetrySettings,
	SessionShareDestination,
	Settings,
	SkillExposure,
	TerminalSettings,
	ThinkingBudgetsSettings,
	TransportSetting,
	TuiMode,
	WarningSettings,
} from "./settings-schema.ts";
/** Cache-warming profile. "idle" also warms between agent runs. */
export const CACHE_WARMING_MODES = ["off", "streaming", "idle"] as const satisfies readonly CacheWarmingMode[];

const DEFAULT_COMPACTION_TOKEN_SETTINGS: Required<CompactionModelOverride> = {
	reserveTokens: SETTINGS_DEFAULTS.compaction.reserveTokens,
	keepRecentTokens: SETTINGS_DEFAULTS.compaction.keepRecentTokens,
};

function isMergeableObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deepMergeObjects(base: Record<string, unknown>, overrides: Record<string, unknown>): Record<string, unknown> {
	const result = { ...base };

	for (const key of Object.keys(overrides)) {
		const overrideValue = overrides[key];
		if (overrideValue === undefined) {
			continue;
		}

		const baseValue = base[key];
		result[key] =
			isMergeableObject(baseValue) && isMergeableObject(overrideValue)
				? deepMergeObjects(baseValue, overrideValue)
				: overrideValue;
	}

	return result;
}

export { applyToolModifiers, DEFAULT_TOOL_NAMES, getToolListError, isToolModifier };

/** Only a nonempty list of modifiers changes the inherited selection. Plain names and [] replace it. */
function inheritsDefaultTools(entries: string[]): boolean {
	return Array.isArray(entries) && entries.length > 0 && entries.every(isToolModifier);
}

function mergeDefaultTools(base: string[] | undefined, overrides: string[] | undefined): string[] | undefined {
	if (overrides === undefined) return base;
	// Settings files are not validated; a malformed value replaces instead of throwing here.
	if (!Array.isArray(base) || !inheritsDefaultTools(overrides)) return overrides;
	return [...base, ...overrides];
}

interface SettingsOverrides extends Settings {
	/** An earlier applyOverrides({ defaultTools: [] }) reset the base before these modifiers. */
	resetDefaultTools?: true;
}

function applySettingsOverrides(base: Settings, { resetDefaultTools, ...overrides }: SettingsOverrides): Settings {
	return deepMergeSettings(resetDefaultTools ? { ...base, defaultTools: [] } : base, overrides);
}

const TOOL_EXPOSURES: readonly string[] = [
	"direct",
	"model-only",
	"codemode",
	"deferred",
	"hidden",
] satisfies ToolExposure[];

function isToolExposure(value: unknown): value is ToolExposure {
	return typeof value === "string" && TOOL_EXPOSURES.includes(value);
}

/**
 * The exposure a `toolExposure` setting gives a tool, or undefined when no entry gives it one. The
 * tool's entry is the one with its exact name, else the first matching pattern.
 */
export function getToolExposureSetting(toolExposure: unknown, toolName: string): ToolExposure | undefined {
	// Settings files are not validated: another shape has no entries, and an entry with another
	// value gives no exposure.
	if (!isMergeableObject(toolExposure)) return undefined;
	const exposure = findToolEntry(toolExposure, toolName);
	return isToolExposure(exposure) ? exposure : undefined;
}

const SKILL_EXPOSURES: readonly string[] = ["direct", "manual"] satisfies SkillExposure[];
const MCP_SKILL_EXPOSURE_PREFIX = "mcp:";

function isSkillExposure(value: unknown): value is SkillExposure {
	return typeof value === "string" && SKILL_EXPOSURES.includes(value);
}

/**
 * The exposure a `skillExposure` setting gives a skill, or undefined when no entry gives it one.
 * Exact entries (`mcp:<name>` for `source === "mcp"`, then `<name>`) win over `*` patterns, and
 * among patterns (`mcp:<pattern>` for `source === "mcp"` and `<pattern>`) the first match wins.
 */
export function getSkillExposureSetting(
	skillExposure: unknown,
	skillName: string,
	source?: string,
): SkillExposure | undefined {
	// Settings files are not validated: another shape has no entries, and an entry with another
	// value gives no exposure.
	if (!isMergeableObject(skillExposure)) return undefined;
	const isMcp = source === "mcp";
	if (isMcp) {
		const scopedName = `${MCP_SKILL_EXPOSURE_PREFIX}${skillName}`;
		if (Object.hasOwn(skillExposure, scopedName)) {
			const exposure = skillExposure[scopedName];
			return isSkillExposure(exposure) ? exposure : undefined;
		}
	}
	if (Object.hasOwn(skillExposure, skillName)) {
		const exposure = skillExposure[skillName];
		return isSkillExposure(exposure) ? exposure : undefined;
	}
	for (const [pattern, exposure] of Object.entries(skillExposure)) {
		if (pattern.startsWith(MCP_SKILL_EXPOSURE_PREFIX)) {
			if (!isMcp) continue;
			const mcpPattern = pattern.slice(MCP_SKILL_EXPOSURE_PREFIX.length);
			if (mcpPattern.includes("*") && toolPatternRegExp(mcpPattern).test(skillName)) {
				return isSkillExposure(exposure) ? exposure : undefined;
			}
			continue;
		}
		if (pattern.includes("*") && toolPatternRegExp(pattern).test(skillName)) {
			return isSkillExposure(exposure) ? exposure : undefined;
		}
	}
	return undefined;
}

/**
 * Merge `toolExposure` of two settings layers. An entry replaces the inherited entry with the same
 * key. The overriding layer's entries come first, so its patterns match before inherited ones.
 */
function mergeToolExposure(base: unknown, overrides: unknown): unknown {
	if (overrides === undefined) return base;
	// Settings files are not validated; a malformed value replaces instead of throwing here.
	if (!isMergeableObject(base) || !isMergeableObject(overrides)) return overrides;
	// The first spread fixes the key order, the last one the values.
	return { ...overrides, ...base, ...overrides };
}

/** Deep merge settings: project/overrides take precedence, nested objects merge recursively */
function deepMergeSettings(base: Settings, overrides: Settings): Settings {
	const merged = deepMergeObjects(base as Record<string, unknown>, overrides as Record<string, unknown>);
	const defaultTools = mergeDefaultTools(base.defaultTools, overrides.defaultTools);
	if (defaultTools !== undefined) merged.defaultTools = defaultTools;
	const toolExposure = mergeToolExposure(base.toolExposure, overrides.toolExposure);
	if (toolExposure !== undefined) merged.toolExposure = toolExposure;
	const skillExposure = mergeToolExposure(base.skillExposure, overrides.skillExposure);
	if (skillExposure !== undefined) merged.skillExposure = skillExposure;
	return merged as Settings;
}

function parseTimeoutSetting(value: unknown, settingName: string): number | undefined {
	const timeoutMs = parseHttpIdleTimeoutMs(value);
	if (timeoutMs !== undefined) {
		return timeoutMs;
	}
	if (value !== undefined) {
		throw new Error(`Invalid ${settingName} setting: ${String(value)}`);
	}
	return undefined;
}

export type SettingsScope = "global" | "project";

/** An undefined value means the entire field was edited. */
type EditedFields = Map<keyof Settings, Set<string> | undefined>;
type ScopedEdits = Record<SettingsScope, EditedFields>;
type PackageEdit = (packages: readonly PackageSource[]) => PackageSource[] | undefined;

interface PackageWrite {
	/** A bulk replacement has no individual edits to replay. */
	edits?: PackageEdit[];
	committed: boolean;
}

function applyPackageEdits(
	packages: PackageSource[] | undefined,
	edits: readonly PackageEdit[],
): PackageSource[] | undefined {
	for (const edit of edits) {
		packages = edit(packages ?? []) ?? packages;
	}
	return packages;
}

function markEdited(fields: EditedFields, field: keyof Settings, nestedKey?: string): void {
	if (nestedKey === undefined) {
		fields.set(field, undefined);
	} else {
		const nested = fields.get(field);
		if (nested) nested.add(nestedKey);
		else if (!fields.has(field)) fields.set(field, new Set([nestedKey]));
	}
}

export interface SettingsManagerCreateOptions {
	projectTrusted?: boolean;
}

type SettingsUpdate = (current: string | undefined) => string | undefined;
type SettingsWriteResult = { kind: "complete" } | { kind: "locked"; error: unknown };
const WRITE_COMPLETE = { kind: "complete" } as const;

export interface SettingsStorage {
	withLock(scope: SettingsScope, fn: SettingsUpdate, options?: { readOnly?: boolean }): void;
	/** Return lock contention without invoking the update if another writer holds the lock. */
	tryWithLock?(scope: SettingsScope, fn: SettingsUpdate): SettingsWriteResult;
}

export interface SettingsError {
	scope: SettingsScope;
	path?: string;
	error: Error;
	/** Distinguishes reported write failures from load diagnostics. */
	kind?: "write";
}

type SettingsPaths = Partial<Record<SettingsScope, string>>;

function toSettingsError(scope: SettingsScope, error: unknown, path?: string): SettingsError {
	return {
		scope,
		...(path ? { path } : {}),
		error: error instanceof Error ? error : new Error(String(error)),
	};
}

const SETTINGS_WRITE_TIMEOUT_MS = 10_000;
const LOCK_RETRY_DELAY_MS = 20;

function retrySettingsWriteSync(write: () => SettingsWriteResult): void {
	const maxAttempts = 10;
	for (let attempt = 1; ; attempt++) {
		const result = write();
		if (result.kind === "complete") return;
		if (attempt === maxAttempts) throw result.error;
		sleepSync(LOCK_RETRY_DELAY_MS);
	}
}

async function retrySettingsWrite(write: () => SettingsWriteResult, signal?: AbortSignal): Promise<void> {
	const deadline = performance.now() + SETTINGS_WRITE_TIMEOUT_MS;
	for (;;) {
		signal?.throwIfAborted();
		const result = write();
		if (result.kind === "complete") return;
		const remaining = deadline - performance.now();
		if (remaining <= 0) throw result.error;
		await sleep(Math.min(LOCK_RETRY_DELAY_MS * (1 + Math.random()), Math.ceil(remaining)), undefined, { signal });
	}
}

export class FileSettingsStorage implements SettingsStorage {
	private globalSettingsPath: string;
	private projectSettingsPath: string;

	constructor(cwd: string, agentDir: string) {
		const resolvedCwd = resolvePath(cwd);
		const resolvedAgentDir = resolvePath(agentDir);
		this.globalSettingsPath = join(resolvedAgentDir, "settings.json");
		this.projectSettingsPath = join(resolvedCwd, CONFIG_DIR_NAME, "settings.json");
	}

	withLock(scope: SettingsScope, fn: SettingsUpdate, options: { readOnly?: boolean } = {}): void {
		if (!options.readOnly) {
			retrySettingsWriteSync(() => this.tryWithLock(scope, fn));
			return;
		}
		const path = scope === "global" ? this.globalSettingsPath : this.projectSettingsPath;
		if (fn(existsSync(path) ? readFileSync(path, "utf-8") : undefined) !== undefined) {
			throw new Error("Cannot write settings in read-only mode");
		}
	}

	tryWithLock(scope: SettingsScope, fn: SettingsUpdate): SettingsWriteResult {
		const path = scope === "global" ? this.globalSettingsPath : this.projectSettingsPath;
		mkdirSync(dirname(path), { recursive: true });
		const destination = resolveSettingsDestination(path);
		const lock = tryAcquireSettingsLock(destination);
		if (lock.kind === "locked") return lock;
		try {
			const next = fn(existsSync(destination) ? readFileSync(destination, "utf-8") : undefined);
			if (next !== undefined) atomicWriteFileSync(destination, next);
			return WRITE_COMPLETE;
		} finally {
			lock.release();
		}
	}
}

export class InMemorySettingsStorage implements SettingsStorage {
	private global: string | undefined;
	private project: string | undefined;

	withLock(scope: SettingsScope, fn: (current: string | undefined) => string | undefined): void {
		const current = scope === "global" ? this.global : this.project;
		const next = fn(current);
		if (next !== undefined) {
			if (scope === "global") {
				this.global = next;
			} else {
				this.project = next;
			}
		}
	}
}

export interface WorkingSessionSettingsLayers {
	global: Settings;
	project: Settings;
	overrides?: SettingsOverrides;
}

export class SettingsManager {
	beforeMutation?: () => void;
	runWorkingSessionActivity?: <T>(action: () => Promise<T>) => Promise<T>;
	private storage: SettingsStorage;
	private globalSettings: Settings;
	private projectSettings: Settings;
	private overrides: SettingsOverrides = {};
	private settings: Settings;
	private projectTrusted: boolean;
	private readonly modified: ScopedEdits = { global: new Map(), project: new Map() };
	private readonly packageWrites: Partial<Record<SettingsScope, PackageWrite>> = {};
	private globalSettingsLoadError: Error | null = null; // Track if global settings file had parse errors
	private projectSettingsLoadError: Error | null = null; // Track if project settings file had parse errors
	private readonly writes: Partial<Record<SettingsScope, { cancel: AbortController; done: Promise<void> }>> = {};
	private readonly deviceWrites = new Set<Promise<string>>();
	private readonly reloadEdits = new Set<ScopedEdits>();
	private reloadSource?: SettingsManager;
	private readonly writeErrors = new Map<SettingsScope | "deviceId", Error>();
	private readonly writesDeferredByLoad = new Set<SettingsScope>();
	private errors: SettingsError[];
	private settingsPaths: SettingsPaths;

	private constructor(
		storage: SettingsStorage,
		initialGlobal: Settings,
		initialProject: Settings,
		globalLoadError: Error | null = null,
		projectLoadError: Error | null = null,
		initialErrors: SettingsError[] = [],
		projectTrusted = true,
		settingsPaths: SettingsPaths = {},
	) {
		this.storage = storage;
		this.globalSettings = initialGlobal;
		this.projectSettings = initialProject;
		this.projectTrusted = projectTrusted;
		this.globalSettingsLoadError = globalLoadError;
		this.projectSettingsLoadError = projectLoadError;
		this.errors = [...initialErrors];
		this.settingsPaths = settingsPaths;
		this.settings = deepMergeSettings(this.globalSettings, this.projectSettings);
	}

	/** Create a SettingsManager that loads from files */
	static create(
		cwd: string,
		agentDir: string = getAgentDir(),
		options: SettingsManagerCreateOptions = {},
	): SettingsManager {
		const resolvedCwd = resolvePath(cwd);
		const resolvedAgentDir = resolvePath(agentDir);
		const storage = new FileSettingsStorage(resolvedCwd, resolvedAgentDir);
		return SettingsManager.fromStorageWithPaths(storage, options, {
			global: join(resolvedAgentDir, "settings.json"),
			project: join(resolvedCwd, CONFIG_DIR_NAME, "settings.json"),
		});
	}

	/** Create a SettingsManager from an arbitrary storage backend */
	static fromStorage(storage: SettingsStorage, options: SettingsManagerCreateOptions = {}): SettingsManager {
		return SettingsManager.fromStorageWithPaths(storage, options);
	}

	/** Create a manager while retaining optional file paths for reported storage errors. */
	private static fromStorageWithPaths(
		storage: SettingsStorage,
		options: SettingsManagerCreateOptions,
		settingsPaths: SettingsPaths = {},
	): SettingsManager {
		const projectTrusted = options.projectTrusted ?? true;
		const globalLoad = SettingsManager.tryLoadFromStorage(storage, "global");
		const projectLoad = SettingsManager.tryLoadFromStorage(storage, "project", projectTrusted);
		const initialErrors: SettingsError[] = [];
		if (globalLoad.error) {
			initialErrors.push(toSettingsError("global", globalLoad.error, settingsPaths.global));
		}
		if (projectLoad.error) {
			initialErrors.push(toSettingsError("project", projectLoad.error, settingsPaths.project));
		}

		return new SettingsManager(
			storage,
			globalLoad.settings,
			projectLoad.settings,
			globalLoad.error,
			projectLoad.error,
			initialErrors,
			projectTrusted,
			settingsPaths,
		);
	}

	/** Create an in-memory SettingsManager (no file I/O) */
	static inMemory(settings: Partial<Settings> = {}, options: SettingsManagerCreateOptions = {}): SettingsManager {
		const storage = new InMemorySettingsStorage();
		const initialSettings = SettingsManager.migrateSettings(structuredClone(settings) as Record<string, unknown>);
		storage.withLock("global", () => JSON.stringify(initialSettings, null, 2));
		return SettingsManager.fromStorage(storage, options);
	}

	private static loadFromStorage(storage: SettingsStorage, scope: SettingsScope, projectTrusted = true): Settings {
		if (scope === "project" && !projectTrusted) {
			return {};
		}

		let content: string | undefined;
		storage.withLock(
			scope,
			(current) => {
				content = current;
				return undefined;
			},
			{ readOnly: true },
		);

		return SettingsManager.parseSettings(content);
	}

	private static parseSettings(content: string | undefined): Settings {
		return content ? SettingsManager.migrateSettings(JSON.parse(stripBom(content))) : {};
	}

	private static tryLoadFromStorage(
		storage: SettingsStorage,
		scope: SettingsScope,
		projectTrusted = true,
	): { settings: Settings; error: Error | null } {
		try {
			return { settings: SettingsManager.loadFromStorage(storage, scope, projectTrusted), error: null };
		} catch (error) {
			return { settings: {}, error: error as Error };
		}
	}

	/** Migrate old settings format to new format */
	private static migrateSettings(settings: Record<string, unknown>): Settings {
		// Migrate queueMode -> steeringMode
		if ("queueMode" in settings && !("steeringMode" in settings)) {
			settings.steeringMode = settings.queueMode;
			delete settings.queueMode;
		}

		// Migrate legacy websockets boolean -> transport enum
		if (!("transport" in settings) && typeof settings.websockets === "boolean") {
			settings.transport = settings.websockets ? "websocket" : "sse";
			delete settings.websockets;
		}

		// Migrate showCacheMissNotices -> notices.*; keys already set in notices win
		if (typeof settings.showCacheMissNotices === "boolean") {
			const shown = settings.showCacheMissNotices;
			const notices = typeof settings.notices === "object" && settings.notices !== null ? settings.notices : {};
			settings.notices = {
				cacheMisses: shown,
				cacheWarming: shown,
				compactionCosts: shown,
				reasoningDrops: shown,
				...notices,
			};
		}
		delete settings.showCacheMissNotices;

		// Migrate old skills object format to new array format
		if (
			"skills" in settings &&
			typeof settings.skills === "object" &&
			settings.skills !== null &&
			!Array.isArray(settings.skills)
		) {
			const skillsSettings = settings.skills as {
				enableSkillCommands?: boolean;
				customDirectories?: unknown;
			};
			if (skillsSettings.enableSkillCommands !== undefined && settings.enableSkillCommands === undefined) {
				settings.enableSkillCommands = skillsSettings.enableSkillCommands;
			}
			if (Array.isArray(skillsSettings.customDirectories) && skillsSettings.customDirectories.length > 0) {
				settings.skills = skillsSettings.customDirectories;
			} else {
				delete settings.skills;
			}
		}

		// Migrate retry.maxDelayMs -> retry.provider.maxRetryDelayMs
		if (
			"retry" in settings &&
			typeof settings.retry === "object" &&
			settings.retry !== null &&
			!Array.isArray(settings.retry)
		) {
			const retrySettings = settings.retry as Record<string, unknown>;
			const providerSettings =
				typeof retrySettings.provider === "object" && retrySettings.provider !== null
					? (retrySettings.provider as Record<string, unknown>)
					: undefined;
			if (
				typeof retrySettings.maxDelayMs === "number" &&
				(providerSettings?.maxRetryDelayMs === undefined || providerSettings?.maxRetryDelayMs === null)
			) {
				retrySettings.provider = {
					...(providerSettings ?? {}),
					maxRetryDelayMs: retrySettings.maxDelayMs,
				};
			}
			delete retrySettings.maxDelayMs;
		}

		return settings as Settings;
	}

	/** A copy of the effective settings: global and project settings merged, with overrides. */
	getSettings(): Settings {
		return structuredClone(this.settings);
	}

	getGlobalSettings(): Settings {
		return structuredClone(this.globalSettings);
	}

	getProjectSettings(): Settings {
		return structuredClone(this.projectSettings);
	}

	getOverrides(): SettingsOverrides {
		return structuredClone(this.overrides);
	}

	/** Restore memory only. Persisted setters still write just their modified fields. */
	restoreWorkingSession(settings: Settings, layers: WorkingSessionSettingsLayers): void {
		this.beforeMutation?.();
		this.globalSettings = structuredClone(layers.global);
		this.projectSettings = this.projectTrusted ? structuredClone(layers.project) : {};
		this.overrides = layers.overrides ? structuredClone(layers.overrides) : {};
		this.settings = structuredClone(settings);
	}

	/**
	 * Refresh a saved working session's settings layers from this manager's loaded storage while
	 * re-applying any recorded transient `applyOverrides()` values.
	 * If a settings file failed to load from storage (e.g. invalid JSON), keep that scope's saved layer.
	 */
	refreshWorkingSessionSettings(savedLayers: WorkingSessionSettingsLayers): {
		settings: Settings;
		settingsLayers: WorkingSessionSettingsLayers;
	} {
		const global = this.globalSettingsLoadError ? structuredClone(savedLayers.global) : this.getGlobalSettings();
		const project = this.projectTrusted
			? this.projectSettingsLoadError
				? structuredClone(savedLayers.project)
				: this.getProjectSettings()
			: {};
		const overrides =
			savedLayers.overrides && Object.keys(savedLayers.overrides).length > 0
				? structuredClone(savedLayers.overrides)
				: undefined;
		const merged = deepMergeSettings(global, project);
		const settings = overrides ? applySettingsOverrides(merged, overrides) : merged;
		return {
			settings: structuredClone(settings),
			settingsLayers: {
				global,
				project,
				...(overrides ? { overrides } : {}),
			},
		};
	}

	/** Resource overrides are transient too; unchanged file settings retain their native origins. */
	getResourceSettings(): { global: Settings; project: Settings } {
		const global = this.getGlobalSettings();
		const project = this.getProjectSettings();
		const merged = deepMergeSettings(global, project);
		for (const field of ["packages", "extensions", "skills", "prompts", "themes"] as const) {
			if (isDeepStrictEqual(this.settings[field], merged[field])) continue;
			(global as Record<string, unknown>)[field] = structuredClone(this.settings[field]);
			delete project[field];
		}
		return { global, project };
	}

	isProjectTrusted(): boolean {
		return this.projectTrusted;
	}

	setProjectTrusted(trusted: boolean): void {
		this.beforeMutation?.();
		if (this.projectTrusted === trusted) {
			return;
		}

		this.projectTrusted = trusted;
		this.overrides = {};
		this.modified.project = new Map();
		delete this.packageWrites.project;

		if (!trusted) {
			this.writes.project?.cancel.abort();
			delete this.writes.project;
			this.writeErrors.delete("project");
			this.writesDeferredByLoad.delete("project");
			this.projectSettings = {};
			this.projectSettingsLoadError = null;
			this.settings = deepMergeSettings(this.globalSettings, this.projectSettings);
			return;
		}

		const projectLoad = SettingsManager.tryLoadFromStorage(this.storage, "project", trusted);
		this.projectSettings = projectLoad.settings;
		this.projectSettingsLoadError = projectLoad.error;
		if (projectLoad.error) {
			this.recordError("project", projectLoad.error);
		}
		this.settings = deepMergeSettings(this.globalSettings, this.projectSettings);
	}

	async reload(): Promise<void> {
		return this.runWorkingSessionActivity ? this.runWorkingSessionActivity(() => this._reload()) : this._reload();
	}

	private async _reload(): Promise<void> {
		this.beforeMutation?.();
		const source = this.reloadSource ?? this;
		// Wait for writes already queued, including a new batch that starts while we wait.
		for (;;) {
			const global = source.writes.global;
			const project = source.writes.project;
			await source.flush();
			if (
				(!source.writes.global || source.writes.global === global) &&
				(!source.writes.project || source.writes.project === project)
			)
				break;
		}
		this.applyReload(
			SettingsManager.tryLoadFromStorage(this.storage, "global"),
			SettingsManager.tryLoadFromStorage(this.storage, "project", this.projectTrusted),
		);
	}

	/** Give resource reload an isolated settings manager backed by the same storage. */
	stageReload() {
		this.beforeMutation?.();
		const settings = new SettingsManager(
			this.storage,
			this.getGlobalSettings(),
			this.getProjectSettings(),
			this.globalSettingsLoadError,
			this.projectSettingsLoadError,
			[],
			this.projectTrusted,
			this.settingsPaths,
		);
		settings.reloadSource = this;
		// Flushing clears dirty fields, but edits made during discovery and shutdown must still win.
		const edits: ScopedEdits = { global: new Map(), project: new Map() };
		const projectTrust = this.modified.project;
		this.reloadEdits.add(edits);
		const discard = () => {
			delete settings.reloadSource;
			return this.reloadEdits.delete(edits);
		};
		return {
			settings,
			discard,
			commit: () => {
				discard();
				this.copyEditedSettings(settings.globalSettings, "global", edits.global);
				const useProject = this.projectTrusted && settings.projectTrusted && this.modified.project === projectTrust;
				if (useProject) this.copyEditedSettings(settings.projectSettings, "project", edits.project);
				this.applyReload(
					{ settings: settings.globalSettings, error: settings.globalSettingsLoadError },
					useProject
						? { settings: settings.projectSettings, error: settings.projectSettingsLoadError }
						: undefined,
					edits,
				);
			},
		};
	}

	private applyReload(
		globalLoad: ReturnType<typeof SettingsManager.tryLoadFromStorage>,
		projectLoad?: ReturnType<typeof SettingsManager.tryLoadFromStorage>,
		edits?: ScopedEdits,
	): void {
		if (!globalLoad.error) {
			this.globalSettings = globalLoad.settings;
			this.globalSettingsLoadError = null;
			this.acceptReloadedScope("global", edits?.global);
		} else {
			this.globalSettingsLoadError = globalLoad.error;
			this.recordError("global", globalLoad.error);
		}

		this.overrides = {};

		if (projectLoad) {
			if (!projectLoad.error) {
				this.projectSettings = projectLoad.settings;
				this.projectSettingsLoadError = null;
				this.acceptReloadedScope("project", edits?.project);
			} else {
				this.projectSettingsLoadError = projectLoad.error;
				this.recordError("project", projectLoad.error);
			}
		}

		this.settings = deepMergeSettings(this.globalSettings, this.projectSettings);
	}

	private acceptReloadedScope(scope: SettingsScope, edits?: EditedFields): void {
		const dirty = this.modified[scope];
		// Reload adopts the disk state. Only edits made during staged discovery can still be pending.
		if (!edits) {
			dirty.clear();
		} else {
			for (const [field, nested] of dirty) {
				if (!edits.has(field)) {
					dirty.delete(field);
				} else {
					const newer = edits.get(field);
					if (newer) {
						const pending = new Set(nested ? [...nested].filter((key) => newer.has(key)) : newer);
						if (pending.size) dirty.set(field, pending);
						else dirty.delete(field);
					}
				}
			}
		}
		if (!dirty.has("packages")) {
			delete this.packageWrites[scope];
		}
		if (!dirty.size) {
			this.writeErrors.delete(scope);
			this.writesDeferredByLoad.delete(scope);
		} else if (this.writesDeferredByLoad.has(scope)) {
			// These newer edits never reached storage. Only resume them after the load succeeds.
			this.enqueueWrite(scope);
		}
	}

	private copyEditedSettings(target: Settings, scope: SettingsScope, edits = this.modified[scope]): void {
		const source = scope === "global" ? this.globalSettings : this.projectSettings;
		for (const [field, nested] of edits) {
			const value: unknown = source[field];
			if (!nested || (value !== undefined && !isMergeableObject(value))) {
				SettingsManager.copySetting(target, source, field);
				continue;
			}
			const merged = { ...(target[field] as Record<string, unknown> | undefined) };
			for (const key of nested) {
				const replacement = value?.[key];
				if (replacement === undefined) delete merged[key];
				else merged[key] = replacement;
			}
			(target as Record<string, unknown>)[field] =
				value === undefined && Object.keys(merged).length === 0 ? undefined : merged;
		}
	}

	/** Apply additional overrides on top of current settings */
	applyOverrides(overrides: SettingsOverrides): void {
		this.beforeMutation?.();
		const previous = this.overrides;
		this.overrides = applySettingsOverrides(previous, overrides);
		if (overrides.defaultTools !== undefined && !inheritsDefaultTools(overrides.defaultTools)) {
			delete this.overrides.resetDefaultTools;
		} else if (
			overrides.defaultTools !== undefined &&
			(overrides.resetDefaultTools || previous.defaultTools?.length === 0)
		) {
			this.overrides.resetDefaultTools = true;
		}
		this.settings = applySettingsOverrides(this.settings, overrides);
	}

	private refreshSetting(field: keyof Settings, nestedKey?: string): void {
		if (nestedKey !== undefined) {
			const overrideNested: unknown = this.overrides[field];
			if (isMergeableObject(overrideNested)) {
				delete overrideNested[nestedKey];
				if (Object.keys(overrideNested).length === 0) delete this.overrides[field];
			}
		} else {
			delete this.overrides[field];
		}
		const merged = deepMergeSettings(this.globalSettings, this.projectSettings);
		SettingsManager.copySetting(this.settings, merged, field, nestedKey);
	}

	private static copySetting(target: Settings, source: Settings, field: keyof Settings, nestedKey?: string): void {
		let value: unknown = source[field];
		if (nestedKey !== undefined) {
			const nested = { ...(target[field] as Record<string, unknown>) };
			const replacement = (value as Record<string, unknown> | undefined)?.[nestedKey];
			if (replacement === undefined) delete nested[nestedKey];
			else nested[nestedKey] = replacement;
			value = nested;
		}
		(target as Record<string, unknown>)[field] = value;
	}

	/** Mark a global field as modified during this session */
	private markModified(field: keyof Settings, nestedKey?: string): void {
		this.recordGlobalEdit(field, nestedKey);
		markEdited(this.modified.global, field, nestedKey);
	}

	private recordGlobalEdit(field: keyof Settings, nestedKey?: string): void {
		this.recordReloadEdit("global", field, nestedKey);
		this.refreshSetting(field, nestedKey);
	}

	/** Mark a project field as modified during this session */
	private markProjectModified(field: keyof Settings): void {
		this.recordReloadEdit("project", field);
		markEdited(this.modified.project, field);
	}

	private recordReloadEdit(scope: SettingsScope, field: keyof Settings, nestedKey?: string): void {
		for (const edits of this.reloadEdits) {
			markEdited(edits[scope], field, nestedKey);
		}
	}

	private assertProjectTrustedForWrite(): void {
		if (!this.projectTrusted) {
			throw new Error("Project is not trusted; refusing to write project settings");
		}
	}

	private recordError(scope: SettingsScope, error: unknown): void {
		this.errors.push(toSettingsError(scope, error, this.settingsPaths[scope]));
	}

	private recordWriteError(write: SettingsScope | "deviceId", error: unknown): void {
		const scope = write === "deviceId" ? "global" : write;
		const diagnostic = toSettingsError(scope, error, this.settingsPaths[scope]);
		this.writeErrors.set(write, diagnostic.error);
		this.errors.push({ ...diagnostic, kind: "write" });
	}

	private enqueueWrite(scope: SettingsScope): void {
		if (!this.getSettingsLoadError(scope)) {
			this.writesDeferredByLoad.delete(scope);
		}
		if (this.writes[scope]) return;
		const cancel = new AbortController();
		const done = Promise.resolve().then(async () => {
			try {
				do {
					await retrySettingsWrite(() => this.persistScopedSettings(scope), cancel.signal);
				} while (!cancel.signal.aborted && this.modified[scope].size);
				if (!cancel.signal.aborted) this.writeErrors.delete(scope);
			} catch (error) {
				if (!cancel.signal.aborted) this.recordWriteError(scope, error);
			} finally {
				if (!cancel.signal.aborted) delete this.writes[scope];
			}
		});
		this.writes[scope] = { cancel, done };
	}

	private persistScopedSettings(scope: SettingsScope): SettingsWriteResult {
		const fields = this.modified[scope];
		if (!fields.size) return WRITE_COMPLETE;
		const packageWrite = this.packageWrites[scope];
		const packageEdits = packageWrite?.edits;
		const recovering = this.getSettingsLoadError(scope) !== null;
		let persistedPackages: PackageSource[] | undefined;
		let recoveredSettings: Settings | undefined;
		const result = this.tryStorageWrite(scope, (current) => {
			const mergedSettings = SettingsManager.parseSettings(current);
			const storedPackages = mergedSettings.packages;
			this.copyEditedSettings(mergedSettings, scope, fields);
			if (packageEdits) {
				// Apply source edits to the locked file, not the snapshot used for the immediate in-memory update.
				persistedPackages = applyPackageEdits(storedPackages, packageEdits);
				mergedSettings.packages = persistedPackages;
			}
			if (recovering) {
				recoveredSettings = mergedSettings;
			}
			if (packageEdits && persistedPackages === storedPackages && fields.size === 1) {
				return;
			}
			return JSON.stringify(mergedSettings, null, 2);
		});
		if (result.kind === "complete") {
			if (recoveredSettings) {
				this.writesDeferredByLoad.delete(scope);
				if (scope === "global") {
					this.globalSettings = recoveredSettings;
					this.globalSettingsLoadError = null;
				} else {
					this.projectSettings = recoveredSettings;
					this.projectSettingsLoadError = null;
				}
				this.settings = applySettingsOverrides(
					deepMergeSettings(this.globalSettings, this.projectSettings),
					this.overrides,
				);
			} else if (packageEdits) {
				const settings = scope === "global" ? this.globalSettings : this.projectSettings;
				if (persistedPackages === undefined) {
					delete settings.packages;
				} else {
					settings.packages = persistedPackages;
				}
				if (this.overrides.packages === undefined) {
					this.refreshSetting("packages");
				}
			}
			if (packageWrite) {
				packageWrite.committed = true;
				delete this.packageWrites[scope];
			}
			// No await between writing and clearing: another setter can start a fresh batch.
			fields.clear();
		}
		return result;
	}

	private tryStorageWrite(scope: SettingsScope, update: SettingsUpdate): SettingsWriteResult {
		if (this.storage.tryWithLock) return this.storage.tryWithLock(scope, update);
		this.storage.withLock(scope, update);
		return WRITE_COMPLETE;
	}

	private getSettingsLoadError(scope: SettingsScope): Error | null {
		return scope === "global" ? this.globalSettingsLoadError : this.projectSettingsLoadError;
	}

	private save(scope: SettingsScope = "global"): void {
		const loadError = this.getSettingsLoadError(scope);
		if (loadError) {
			this.writesDeferredByLoad.add(scope);
			this.writeErrors.set(scope, loadError);
			return;
		}

		this.enqueueWrite(scope);
	}

	private saveProjectSettings(settings: Settings): void {
		this.assertProjectTrustedForWrite();
		this.projectSettings = structuredClone(settings);
		this.save("project");
	}

	private updateProjectSettings(field: keyof Settings, update: (settings: Settings) => void): void {
		this.assertProjectTrustedForWrite();
		const projectSettings = structuredClone(this.projectSettings);
		update(projectSettings);
		this.markProjectModified(field);
		this.saveProjectSettings(projectSettings);
		this.refreshSetting(field);
	}

	async flush(): Promise<void> {
		await Promise.allSettled([this.writes.global?.done, this.writes.project?.done, ...this.deviceWrites]);
	}

	/** Wait for queued writes and report only edits that still could not be saved. */
	async flushWrites(): Promise<SettingsError[]> {
		await this.flush();
		return Array.from(this.writeErrors, ([write, error]) => {
			const scope = write === "deviceId" ? "global" : write;
			return toSettingsError(scope, error, this.settingsPaths[scope]);
		});
	}

	/** Wait for a package edit, checking on-disk declarations when the in-memory edit was a no-op. */
	async flushPackageWrites(scope: SettingsScope, edit?: PackageEdit): Promise<boolean> {
		if (edit) {
			if (scope === "project") {
				this.assertProjectTrustedForWrite();
			}
			const { settings, error } = SettingsManager.tryLoadFromStorage(this.storage, scope, this.projectTrusted);
			if (error) {
				throw new SettingsPersistenceError([toSettingsError(scope, error, this.settingsPaths[scope])]);
			}
			const next = edit(settings.packages ?? []);
			if (next === undefined) {
				return false;
			}
			const pending = this.packageWrites[scope];
			if (!pending) {
				this.setPackageList(scope, next, edit);
			} else {
				this.beforeMutation?.();
				this.recordReloadEdit(scope, "packages");
				if (pending.edits && edit(applyPackageEdits(settings.packages, pending.edits) ?? []) !== undefined) {
					// The disk changed since load. A different pending edit cannot satisfy this request.
					pending.edits.push(edit);
				}
			}
		}
		const write = this.packageWrites[scope];
		if (!write) {
			return false;
		}

		if (!this.writes[scope]) {
			this.beforeMutation?.();
			// A checked retry can recover this scope; the write still requires parsing the locked file.
			this.enqueueWrite(scope);
		}
		await this.writes[scope]?.done;
		if (!write.committed) {
			const error =
				(this.packageWrites[scope] === write ? this.writeErrors.get(scope) : undefined) ??
				new Error("Package settings write was canceled");
			throw new SettingsPersistenceError([toSettingsError(scope, error, this.settingsPaths[scope])]);
		}
		return true;
	}

	/** Diagnostics may be drained by UI; unresolved storage failures must still veto a safe cut. */
	async flushWorkingSession(): Promise<void> {
		await this.flush();
		const errors = new Set(this.writeErrors.values());
		if (this.globalSettingsLoadError) errors.add(this.globalSettingsLoadError);
		if (this.projectSettingsLoadError) errors.add(this.projectSettingsLoadError);
		if (errors.size)
			throw new Error(`Native settings flush failed: ${Array.from(errors, (error) => error.message).join("; ")}`);
	}

	drainErrors(): SettingsError[] {
		const drained = [...this.errors];
		this.errors = [];
		return drained;
	}

	getLastChangelogVersion(): string | undefined {
		return this.settings.lastChangelogVersion;
	}

	setLastChangelogVersion(version: string): void {
		this.beforeMutation?.();
		this.globalSettings.lastChangelogVersion = version;
		this.markModified("lastChangelogVersion");
		this.save();
	}

	getLastChangelogForkCommit(): string | undefined {
		return this.settings.lastChangelogForkCommit;
	}

	setLastChangelogForkCommit(commit: string): void {
		this.beforeMutation?.();
		this.globalSettings.lastChangelogForkCommit = commit;
		this.markModified("lastChangelogForkCommit");
		this.save();
	}

	getRadiusIntroShown(): boolean {
		return this.globalSettings.radiusIntroShown === true || this.settings.radiusIntroShown === true;
	}

	setRadiusIntroShown(): void {
		this.beforeMutation?.();
		this.globalSettings.radiusIntroShown = true;
		this.markModified("radiusIntroShown");
		this.save();
	}
	getExtensionChangelogVersion(key: string): string | undefined {
		return this.settings.extensionChangelogVersions?.[key];
	}

	setExtensionChangelogVersion(key: string, version: string): void {
		this.beforeMutation?.();
		this.globalSettings.extensionChangelogVersions = {
			...(this.globalSettings.extensionChangelogVersions ?? {}),
			[key]: version,
		};
		this.markModified("extensionChangelogVersions", key);
		this.save();
	}

	getSessionDir(): string | undefined {
		const sessionDir = this.settings.sessionDir;
		return sessionDir ? normalizePath(sessionDir) : sessionDir;
	}

	getDefaultProvider(): string | undefined {
		return this.settings.defaultProvider;
	}

	getDefaultModel(): string | undefined {
		return this.settings.defaultModel;
	}

	setDefaultProvider(provider: string): void {
		this.beforeMutation?.();
		this.globalSettings.defaultProvider = provider;
		this.markModified("defaultProvider");
		this.save();
	}

	setDefaultModel(modelId: string): void {
		this.beforeMutation?.();
		this.globalSettings.defaultModel = modelId;
		this.markModified("defaultModel");
		this.save();
	}

	setDefaultModelAndProvider(provider: string, modelId: string): void {
		this.beforeMutation?.();
		this.globalSettings.defaultProvider = provider;
		this.globalSettings.defaultModel = modelId;
		this.markModified("defaultProvider");
		this.markModified("defaultModel");
		this.save();
	}

	getSteeringMode(): "all" | "one-at-a-time" {
		return this.settings.steeringMode || SETTINGS_DEFAULTS.steeringMode;
	}

	setSteeringMode(mode: "all" | "one-at-a-time"): void {
		this.beforeMutation?.();
		this.globalSettings.steeringMode = mode;
		this.markModified("steeringMode");
		this.save();
	}

	getFollowUpMode(): "all" | "one-at-a-time" {
		return this.settings.followUpMode || SETTINGS_DEFAULTS.followUpMode;
	}

	setFollowUpMode(mode: "all" | "one-at-a-time"): void {
		this.beforeMutation?.();
		this.globalSettings.followUpMode = mode;
		this.markModified("followUpMode");
		this.save();
	}

	getThemeSetting(): string | undefined {
		const value = this.settings.theme;
		if (typeof value === "string") return value;
		return undefined;
	}

	getTheme(): string | undefined {
		const theme = this.getThemeSetting();
		return theme?.includes("/") ? undefined : theme;
	}

	setTheme(theme: string): void {
		this.beforeMutation?.();
		this.globalSettings.theme = theme;
		this.markModified("theme");
		this.save();
	}

	getDefaultThinkingLevel(): ThinkingLevel | undefined {
		return this.settings.defaultThinkingLevel;
	}

	setDefaultThinkingLevel(level: ThinkingLevel): void {
		this.beforeMutation?.();
		this.globalSettings.defaultThinkingLevel = level;
		this.markModified("defaultThinkingLevel");
		this.save();
	}

	getModelThinkingLevel(provider: string, modelId: string): ThinkingLevel | undefined {
		return this.settings.modelThinkingLevels?.[`${provider}/${modelId}`];
	}

	getAllModelThinkingLevels(): Record<string, ThinkingLevel> {
		return { ...(this.settings.modelThinkingLevels ?? {}) };
	}

	setModelThinkingLevel(provider: string, modelId: string, level: ThinkingLevel): void {
		this.beforeMutation?.();
		if (!this.globalSettings.modelThinkingLevels) {
			this.globalSettings.modelThinkingLevels = {};
		}
		this.globalSettings.modelThinkingLevels[`${provider}/${modelId}`] = level;
		this.markModified("modelThinkingLevels", `${provider}/${modelId}`);
		this.save();
	}

	removeModelThinkingLevel(provider: string, modelId: string): void {
		this.beforeMutation?.();
		delete this.globalSettings.modelThinkingLevels?.[`${provider}/${modelId}`];
		if (
			this.globalSettings.modelThinkingLevels &&
			Object.keys(this.globalSettings.modelThinkingLevels).length === 0
		) {
			delete this.globalSettings.modelThinkingLevels;
		}
		this.markModified("modelThinkingLevels", `${provider}/${modelId}`);
		this.save();
	}

	getTransport(): TransportSetting {
		return this.settings.transport ?? SETTINGS_DEFAULTS.transport;
	}

	setTransport(transport: TransportSetting): void {
		this.beforeMutation?.();
		this.globalSettings.transport = transport;
		this.markModified("transport");
		this.save();
	}

	getSessionShareDestination(): SessionShareDestination {
		const destination = this.settings.sessionShareDestination;
		return destination === "gist" || destination === "radius"
			? destination
			: SETTINGS_DEFAULTS.sessionShareDestination;
	}

	setSessionShareDestination(destination: SessionShareDestination): void {
		this.beforeMutation?.();
		this.globalSettings.sessionShareDestination = destination;
		this.markModified("sessionShareDestination");
		this.save();
	}

	getCompactionEnabled(): boolean {
		return this.settings.compaction?.enabled ?? SETTINGS_DEFAULTS.compaction.enabled;
	}

	setCompactionEnabled(enabled: boolean): void {
		this.beforeMutation?.();
		if (!this.globalSettings.compaction) {
			this.globalSettings.compaction = {};
		}
		this.globalSettings.compaction.enabled = enabled;
		this.markModified("compaction", "enabled");
		this.save();
	}

	private getCompactionTokenSetting(
		field: keyof CompactionModelOverride,
		model?: Pick<Model<string>, "provider" | "id">,
	): number {
		const compaction = this.settings.compaction;
		const ordinary = compaction?.[field];
		if (ordinary !== undefined && (typeof ordinary !== "number" || !Number.isSafeInteger(ordinary) || ordinary < 0)) {
			throw new Error(
				`Invalid compaction.${field} setting: ${String(ordinary)}. Expected a non-negative safe integer.`,
			);
		}

		const modelKey = model ? `${model.provider}/${model.id}` : undefined;
		const entry = modelKey !== undefined ? compaction?.modelOverrides?.[modelKey] : undefined;
		if (entry !== undefined && !isMergeableObject(entry)) {
			throw new Error(
				`Invalid compaction.modelOverrides["${modelKey}"] setting: ${String(entry)}. Expected an object.`,
			);
		}
		const override = entry?.[field];
		if (override !== undefined && (typeof override !== "number" || !Number.isSafeInteger(override) || override < 0)) {
			throw new Error(
				`Invalid compaction.modelOverrides["${modelKey}"].${field} setting: ${String(override)}. Expected a non-negative safe integer.`,
			);
		}
		return override ?? ordinary ?? DEFAULT_COMPACTION_TOKEN_SETTINGS[field];
	}

	getCompactionReserveTokens(model?: Pick<Model<string>, "provider" | "id">): number {
		return this.getCompactionTokenSetting("reserveTokens", model);
	}

	getCompactionKeepRecentTokens(model?: Pick<Model<string>, "provider" | "id">): number {
		return this.getCompactionTokenSetting("keepRecentTokens", model);
	}

	/** Resolve each token setting through model override, ordinary setting, then built-in default. */
	getCompactionSettings(model?: Pick<Model<string>, "provider" | "id">): {
		enabled: boolean;
		reserveTokens: number;
		keepRecentTokens: number;
	} {
		return {
			enabled: this.getCompactionEnabled(),
			reserveTokens: this.getCompactionReserveTokens(model),
			keepRecentTokens: this.getCompactionKeepRecentTokens(model),
		};
	}

	getBranchSummarySettings(): { reserveTokens: number; skipPrompt: boolean } {
		const reserveTokens = this.settings.branchSummary?.reserveTokens;
		if (
			reserveTokens !== undefined &&
			(typeof reserveTokens !== "number" || !Number.isSafeInteger(reserveTokens) || reserveTokens < 0)
		) {
			throw new Error(
				`Invalid branchSummary.reserveTokens setting: ${String(reserveTokens)}. Expected a non-negative safe integer.`,
			);
		}
		return {
			reserveTokens: reserveTokens ?? SETTINGS_DEFAULTS.branchSummary.reserveTokens,
			skipPrompt: this.settings.branchSummary?.skipPrompt ?? SETTINGS_DEFAULTS.branchSummary.skipPrompt,
		};
	}

	getBranchSummarySkipPrompt(): boolean {
		return this.settings.branchSummary?.skipPrompt ?? SETTINGS_DEFAULTS.branchSummary.skipPrompt;
	}

	getRetryEnabled(): boolean {
		return this.settings.retry?.enabled ?? SETTINGS_DEFAULTS.retry.enabled;
	}

	setRetryEnabled(enabled: boolean): void {
		this.beforeMutation?.();
		if (!this.globalSettings.retry) {
			this.globalSettings.retry = {};
		}
		this.globalSettings.retry.enabled = enabled;
		this.markModified("retry", "enabled");
		this.save();
	}

	getRetrySettings(): { enabled: boolean; maxRetries: number; baseDelayMs: number; maxAgentDelayMs: number } {
		return {
			enabled: this.getRetryEnabled(),
			maxRetries: this.settings.retry?.maxRetries ?? SETTINGS_DEFAULTS.retry.maxRetries,
			baseDelayMs: this.settings.retry?.baseDelayMs ?? SETTINGS_DEFAULTS.retry.baseDelayMs,
			maxAgentDelayMs: this.settings.retry?.maxAgentDelayMs ?? SETTINGS_DEFAULTS.retry.maxAgentDelayMs,
		};
	}

	getHttpIdleTimeoutMs(): number {
		return parseTimeoutSetting(this.settings.httpIdleTimeoutMs, "httpIdleTimeoutMs") ?? DEFAULT_HTTP_IDLE_TIMEOUT_MS;
	}

	setHttpIdleTimeoutMs(timeoutMs: number): void {
		this.beforeMutation?.();
		if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
			throw new Error(`Invalid httpIdleTimeoutMs setting: ${String(timeoutMs)}`);
		}
		this.globalSettings.httpIdleTimeoutMs = Math.floor(timeoutMs);
		this.markModified("httpIdleTimeoutMs");
		this.save();
	}

	/** Read from global settings only because warming costs money. */
	getCacheWarmingMode(): CacheWarmingMode {
		const mode = this.globalSettings.cacheWarming;
		return mode !== undefined && CACHE_WARMING_MODES.includes(mode) ? mode : SETTINGS_DEFAULTS.cacheWarming;
	}

	setCacheWarmingMode(mode: CacheWarmingMode): void {
		this.beforeMutation?.();
		this.globalSettings.cacheWarming = mode;
		this.markModified("cacheWarming");
		this.save();
	}

	/** Whether an idle managed interactive session restarts itself when loaded extension code or the installed Pi runtime has changed on disk. */
	getRestartWhenStale(): boolean {
		return this.settings.restartWhenStale ?? SETTINGS_DEFAULTS.restartWhenStale;
	}

	getProviderRetrySettings(): { timeoutMs?: number; maxRetries?: number; maxRetryDelayMs: number } {
		return {
			timeoutMs: this.settings.retry?.provider?.timeoutMs,
			maxRetries: this.settings.retry?.provider?.maxRetries,
			maxRetryDelayMs:
				this.settings.retry?.provider?.maxRetryDelayMs ?? SETTINGS_DEFAULTS.retry.provider.maxRetryDelayMs,
		};
	}

	getWebSocketConnectTimeoutMs(): number | undefined {
		return parseTimeoutSetting(this.settings.websocketConnectTimeoutMs, "websocketConnectTimeoutMs");
	}

	getHideThinkingBlock(): boolean {
		return this.settings.hideThinkingBlock ?? SETTINGS_DEFAULTS.hideThinkingBlock;
	}

	getCompactView(): CompactView {
		const value = this.globalSettings.compactView;
		return value === "hybrid" ? value : value === true;
	}

	setCompactView(compactView: CompactView): void {
		this.beforeMutation?.();
		this.globalSettings.compactView = compactView;
		this.markModified("compactView");
		this.save();
	}

	getExternalEditorCommand(): string {
		const configuredEditor = this.settings.externalEditor;
		if (typeof configuredEditor === "string" && configuredEditor.trim() !== "") {
			return configuredEditor;
		}
		const environmentEditor = process.env.VISUAL || process.env.EDITOR;
		if (environmentEditor) {
			return environmentEditor;
		}
		return process.platform === "win32" ? "notepad" : "nano";
	}

	setHideThinkingBlock(hide: boolean): void {
		this.beforeMutation?.();
		this.globalSettings.hideThinkingBlock = hide;
		this.markModified("hideThinkingBlock");
		this.save();
	}

	getShellPath(): string | undefined {
		const shellPath = this.settings.shellPath;
		return shellPath ? normalizePath(shellPath) : shellPath;
	}

	setShellPath(path: string | undefined): void {
		this.beforeMutation?.();
		this.globalSettings.shellPath = path;
		this.markModified("shellPath");
		this.save();
	}

	getQuietStartup(): QuietStartup {
		const value = this.settings.quietStartup;
		return value === true || value === "header" ? value : SETTINGS_DEFAULTS.quietStartup;
	}

	setQuietStartup(quiet: QuietStartup): void {
		this.beforeMutation?.();
		this.globalSettings.quietStartup = quiet;
		this.markModified("quietStartup");
		this.save();
	}

	getDefaultProjectTrust(): DefaultProjectTrust {
		const value = this.globalSettings.defaultProjectTrust;
		return value === "always" || value === "never" ? value : SETTINGS_DEFAULTS.defaultProjectTrust;
	}

	setDefaultProjectTrust(defaultProjectTrust: DefaultProjectTrust): void {
		this.beforeMutation?.();
		this.globalSettings.defaultProjectTrust = defaultProjectTrust;
		this.markModified("defaultProjectTrust");
		this.save();
	}

	getShellCommandPrefix(): string | undefined {
		return this.settings.shellCommandPrefix;
	}

	setShellCommandPrefix(prefix: string | undefined): void {
		this.beforeMutation?.();
		this.globalSettings.shellCommandPrefix = prefix;
		this.markModified("shellCommandPrefix");
		this.save();
	}

	getNpmCommand(): string[] | undefined {
		return this.settings.npmCommand ? [...this.settings.npmCommand] : undefined;
	}

	setNpmCommand(command: string[] | undefined): void {
		this.beforeMutation?.();
		this.globalSettings.npmCommand = command ? [...command] : undefined;
		this.markModified("npmCommand");
		this.save();
	}

	getCollapseChangelog(): boolean {
		return this.settings.collapseChangelog ?? SETTINGS_DEFAULTS.collapseChangelog;
	}

	setCollapseChangelog(collapse: boolean): void {
		this.beforeMutation?.();
		this.globalSettings.collapseChangelog = collapse;
		this.markModified("collapseChangelog");
		this.save();
	}

	getEnableAnalytics(): boolean {
		return this.settings.enableAnalytics ?? SETTINGS_DEFAULTS.enableAnalytics;
	}

	getTrackingId(): string | undefined {
		return this.settings.trackingId;
	}

	/** Set the analytics opt-in preference; generates a tracking identifier on first opt-in */
	setEnableAnalytics(enabled: boolean): void {
		this.beforeMutation?.();
		this.globalSettings.enableAnalytics = enabled;
		this.markModified("enableAnalytics");
		if (enabled && !this.globalSettings.trackingId) {
			this.globalSettings.trackingId = randomUUID();
			this.markModified("trackingId");
		}
		this.save();
	}

	/**
	 * Stable ID of this installation, e.g. sent to OpenAI as its agent host ID.
	 * Created on first use. Project settings are ignored so a committed project
	 * settings file cannot give every clone the same ID.
	 */
	getOrCreateDeviceId(): string {
		const cached = this.globalSettings.deviceId;
		if (typeof cached === "string" && cached) {
			this.writeErrors.delete("deviceId");
			return cached;
		}
		this.beforeMutation?.();
		let deviceId = "";
		try {
			retrySettingsWriteSync(() =>
				this.tryDeviceIdWrite((id) => {
					deviceId = id;
				}),
			);
		} catch (error) {
			this.recordWriteError("deviceId", error);
			throw error;
		}
		return this.acceptDeviceId(deviceId);
	}

	/** Get the same stable installation ID without blocking the event loop on contention. */
	async getOrCreateDeviceIdAsync(signal?: AbortSignal): Promise<string> {
		signal?.throwIfAborted();
		const cached = this.globalSettings.deviceId;
		if (typeof cached === "string" && cached) {
			this.writeErrors.delete("deviceId");
			return cached;
		}
		this.beforeMutation?.();
		let deviceId = "";
		const write = retrySettingsWrite(
			() =>
				this.tryDeviceIdWrite((id) => {
					deviceId = id;
				}),
			signal,
		).then(() => this.acceptDeviceId(deviceId));
		this.deviceWrites.add(write);
		try {
			return await write;
		} catch (error) {
			if (!signal?.aborted) this.recordWriteError("deviceId", error);
			throw error;
		} finally {
			this.deviceWrites.delete(write);
		}
	}

	private tryDeviceIdWrite(accept: (id: string) => void): SettingsWriteResult {
		// Once a competing initializer publishes an ID, readers need not queue behind another writer.
		const stored = SettingsManager.loadFromStorage(this.storage, "global").deviceId;
		if (typeof stored === "string" && stored) {
			accept(stored);
			return WRITE_COMPLETE;
		}
		return this.tryStorageWrite("global", (current) => {
			const settings = SettingsManager.parseSettings(current);
			if (typeof settings.deviceId === "string" && settings.deviceId) {
				accept(settings.deviceId);
				return undefined;
			}
			const deviceId = randomUUID();
			accept(deviceId);
			return JSON.stringify({ ...settings, deviceId }, null, 2);
		});
	}

	private acceptDeviceId(deviceId: string): string {
		this.writeErrors.delete("deviceId");
		this.globalSettings.deviceId = deviceId;
		this.recordGlobalEdit("deviceId");
		return deviceId;
	}

	getPackages(): PackageSource[] {
		return [...(this.settings.packages ?? [])];
	}

	setPackages(packages: PackageSource[]): void {
		this.setPackageList("global", packages);
	}

	setProjectPackages(packages: PackageSource[]): void {
		this.setPackageList("project", packages);
	}

	/** Preview a source edit immediately and apply it to the latest declarations when saving. */
	editPackages(scope: SettingsScope, edit: PackageEdit): boolean {
		const settings = scope === "global" ? this.globalSettings : this.projectSettings;
		const packages = edit(settings.packages ?? []);
		if (!packages) {
			return false;
		}
		this.setPackageList(scope, packages, edit);
		return true;
	}

	private setPackageList(scope: SettingsScope, packages: PackageSource[], edit?: PackageEdit): void {
		this.beforeMutation?.();
		if (scope === "project") {
			this.assertProjectTrustedForWrite();
		}
		const pending = this.packageWrites[scope];
		if (!pending) {
			this.packageWrites[scope] = { edits: edit && [edit], committed: false };
		} else if (edit === undefined) {
			// A bulk replacement supersedes earlier edits and stays a replacement until saved.
			delete pending.edits;
		} else {
			pending.edits?.push(edit);
		}
		if (scope === "global") {
			this.globalSettings.packages = packages;
			this.markModified("packages");
			this.save();
		} else {
			this.updateProjectSettings("packages", (settings) => {
				settings.packages = packages;
			});
		}
	}

	getExtensionPaths(): string[] {
		return [...(this.settings.extensions ?? [])];
	}

	setExtensionPaths(paths: string[]): void {
		this.beforeMutation?.();
		this.globalSettings.extensions = paths;
		this.markModified("extensions");
		this.save();
	}

	setProjectExtensionPaths(paths: string[]): void {
		this.beforeMutation?.();
		this.updateProjectSettings("extensions", (settings) => {
			settings.extensions = paths;
		});
	}

	getSkillPaths(): string[] {
		return [...(this.settings.skills ?? [])];
	}

	setSkillPaths(paths: string[]): void {
		this.beforeMutation?.();
		this.globalSettings.skills = paths;
		this.markModified("skills");
		this.save();
	}

	setProjectSkillPaths(paths: string[]): void {
		this.beforeMutation?.();
		this.updateProjectSettings("skills", (settings) => {
			settings.skills = paths;
		});
	}

	getPromptTemplatePaths(): string[] {
		return [...(this.settings.prompts ?? [])];
	}

	setPromptTemplatePaths(paths: string[]): void {
		this.beforeMutation?.();
		this.globalSettings.prompts = paths;
		this.markModified("prompts");
		this.save();
	}

	setProjectPromptTemplatePaths(paths: string[]): void {
		this.beforeMutation?.();
		this.updateProjectSettings("prompts", (settings) => {
			settings.prompts = paths;
		});
	}

	getThemePaths(): string[] {
		return [...(this.settings.themes ?? [])];
	}

	setThemePaths(paths: string[]): void {
		this.beforeMutation?.();
		this.globalSettings.themes = paths;
		this.markModified("themes");
		this.save();
	}

	setProjectThemePaths(paths: string[]): void {
		this.beforeMutation?.();
		this.updateProjectSettings("themes", (settings) => {
			settings.themes = paths;
		});
	}

	getEnableSkillCommands(): boolean {
		return this.settings.enableSkillCommands ?? SETTINGS_DEFAULTS.enableSkillCommands;
	}

	setEnableSkillCommands(enabled: boolean): void {
		this.beforeMutation?.();
		this.globalSettings.enableSkillCommands = enabled;
		this.markModified("enableSkillCommands");
		this.save();
	}

	getThinkingBudgets(): ThinkingBudgetsSettings | undefined {
		return this.settings.thinkingBudgets;
	}

	getTerminalCapabilityOverrides(): Partial<TerminalCapabilities> {
		const terminal = this.settings.terminal;
		const images = terminal?.images;
		const hyperlinks = terminal?.hyperlinks;
		return {
			...(images === "kitty" || images === "iterm2" || images === "sixel"
				? { images }
				: images === false
					? { images: null }
					: {}),
			...(typeof terminal?.trueColor === "boolean" ? { trueColor: terminal.trueColor } : {}),
			...(hyperlinks === "inline"
				? { hyperlinks: true, inlineUrls: true }
				: typeof hyperlinks === "boolean"
					? { hyperlinks }
					: {}),
		};
	}

	getShowImages(): boolean {
		return this.settings.terminal?.showImages ?? SETTINGS_DEFAULTS.terminal.showImages;
	}

	setShowImages(show: boolean): void {
		this.beforeMutation?.();
		if (!this.globalSettings.terminal) {
			this.globalSettings.terminal = {};
		}
		this.globalSettings.terminal.showImages = show;
		this.markModified("terminal", "showImages");
		this.save();
	}

	getImageWidthCells(): number {
		const width = this.settings.terminal?.imageWidthCells;
		if (typeof width !== "number" || !Number.isFinite(width)) {
			return SETTINGS_DEFAULTS.terminal.imageWidthCells;
		}
		return Math.max(1, Math.floor(width));
	}

	setImageWidthCells(width: number): void {
		this.beforeMutation?.();
		if (!this.globalSettings.terminal) {
			this.globalSettings.terminal = {};
		}
		this.globalSettings.terminal.imageWidthCells = Math.max(1, Math.floor(width));
		this.markModified("terminal", "imageWidthCells");
		this.save();
	}

	getClearOnShrink(): boolean {
		// Settings takes precedence, then env var, then default false
		if (this.settings.terminal?.clearOnShrink !== undefined) {
			return this.settings.terminal.clearOnShrink;
		}
		if (process.env.PI_CLEAR_ON_SHRINK === "1") return true;
		return SETTINGS_DEFAULTS.terminal.clearOnShrink;
	}

	setClearOnShrink(enabled: boolean): void {
		this.beforeMutation?.();
		if (!this.globalSettings.terminal) {
			this.globalSettings.terminal = {};
		}
		this.globalSettings.terminal.clearOnShrink = enabled;
		this.markModified("terminal", "clearOnShrink");
		this.save();
	}

	getShowTerminalProgress(): boolean {
		return this.settings.terminal?.showTerminalProgress ?? SETTINGS_DEFAULTS.terminal.showTerminalProgress;
	}

	setShowTerminalProgress(enabled: boolean): void {
		this.beforeMutation?.();
		if (!this.globalSettings.terminal) {
			this.globalSettings.terminal = {};
		}
		this.globalSettings.terminal.showTerminalProgress = enabled;
		this.markModified("terminal", "showTerminalProgress");
		this.save();
	}

	getTuiMode(): TuiMode {
		return this.settings.tuiMode === "regular" ? "regular" : SETTINGS_DEFAULTS.tuiMode;
	}

	setTuiMode(mode: TuiMode): void {
		this.beforeMutation?.();
		this.globalSettings.tuiMode = mode;
		this.markModified("tuiMode");
		this.save();
	}

	getFullscreenExitOutput(): FullscreenExitOutput {
		return this.settings.fullscreenExitOutput === "resume-hint"
			? "resume-hint"
			: SETTINGS_DEFAULTS.fullscreenExitOutput;
	}

	setFullscreenExitOutput(output: FullscreenExitOutput): void {
		this.beforeMutation?.();
		this.globalSettings.fullscreenExitOutput = output;
		this.markModified("fullscreenExitOutput");
		this.save();
	}

	getFullscreenScrollbar(): ScrollViewScrollbar {
		const mode = this.settings.fullscreenScrollbar;
		return mode === "always" || mode === "hidden" ? mode : SETTINGS_DEFAULTS.fullscreenScrollbar;
	}

	setFullscreenScrollbar(mode: ScrollViewScrollbar): void {
		this.beforeMutation?.();
		this.globalSettings.fullscreenScrollbar = mode;
		this.markModified("fullscreenScrollbar");
		this.save();
	}

	getFullscreenCopyOnSelect(): boolean {
		return this.settings.fullscreenCopyOnSelect ?? SETTINGS_DEFAULTS.fullscreenCopyOnSelect;
	}

	setFullscreenCopyOnSelect(enabled: boolean): void {
		this.beforeMutation?.();
		this.globalSettings.fullscreenCopyOnSelect = enabled;
		this.markModified("fullscreenCopyOnSelect");
		this.save();
	}

	getFullscreenWheelScrollLines(): WheelScrollLines {
		const lines = this.settings.fullscreenWheelScrollLines;
		return typeof lines === "number" && Number.isFinite(lines)
			? Math.max(1, Math.min(100, Math.floor(lines)))
			: SETTINGS_DEFAULTS.fullscreenWheelScrollLines;
	}

	setFullscreenWheelScrollLines(lines: WheelScrollLines): void {
		this.beforeMutation?.();
		this.globalSettings.fullscreenWheelScrollLines =
			lines === "auto" ? lines : Math.max(1, Math.min(100, Math.floor(lines)));
		this.markModified("fullscreenWheelScrollLines");
		this.save();
	}

	getImageAutoResize(): boolean {
		return this.settings.images?.autoResize ?? SETTINGS_DEFAULTS.images.autoResize;
	}

	setImageAutoResize(enabled: boolean): void {
		this.beforeMutation?.();
		if (!this.globalSettings.images) {
			this.globalSettings.images = {};
		}
		this.globalSettings.images.autoResize = enabled;
		this.markModified("images", "autoResize");
		this.save();
	}

	getBlockImages(): boolean {
		return this.settings.images?.blockImages ?? SETTINGS_DEFAULTS.images.blockImages;
	}

	setBlockImages(blocked: boolean): void {
		this.beforeMutation?.();
		if (!this.globalSettings.images) {
			this.globalSettings.images = {};
		}
		this.globalSettings.images.blockImages = blocked;
		this.markModified("images", "blockImages");
		this.save();
	}

	getEnabledModels(): string[] | undefined {
		return this.settings.enabledModels;
	}

	/** The resolved `defaultTools` selection, or undefined when no settings layer sets it. */
	getDefaultTools(): string[] | undefined {
		const tools = this.settings.defaultTools;
		if (tools === undefined) return undefined;
		const entries = Array.isArray(tools) ? tools.filter((tool) => typeof tool === "string") : [];
		// Flattening preserves modifier order, but [] contributes no names. Check the source layers
		// before treating a modifier-only result as an implicit selection of the built-in defaults.
		const inheritedEmpty =
			this.globalSettings.defaultTools?.length === 0 ||
			this.projectSettings.defaultTools?.length === 0 ||
			this.overrides.resetDefaultTools;
		const base =
			!inheritedEmpty && inheritsDefaultTools(entries)
				? DEFAULT_TOOL_NAMES
				: entries.filter((entry) => !isToolModifier(entry));
		return applyToolModifiers(base, entries);
	}

	/**
	 * The `+name` and `-name` entries of the merged `defaultTools` setting, in the order they apply.
	 * `getDefaultTools()` applies them to the tools the setting names. They also apply to tools that
	 * are active without being named, such as tools an extension registers active.
	 */
	getDefaultToolModifiers(): string[] {
		const tools = this.settings.defaultTools;
		// Settings files are not validated; another shape has no entries.
		return Array.isArray(tools) ? tools.filter(isToolModifier) : [];
	}

	/** The exposure the `toolExposure` setting gives a tool, or undefined when no entry gives it one. */
	getToolExposure(toolName: string): ToolExposure | undefined {
		return getToolExposureSetting(this.settings.toolExposure, toolName);
	}

	/** The exposure the `skillExposure` setting gives a skill, or undefined when no entry gives it one. */
	getSkillExposure(skillName: string, source?: string): SkillExposure | undefined {
		return getSkillExposureSetting(this.settings.skillExposure, skillName, source);
	}

	setEnabledModels(patterns: string[] | undefined): void {
		this.beforeMutation?.();
		this.globalSettings.enabledModels = patterns;
		this.markModified("enabledModels");
		this.save();
	}

	getDoubleEscapeAction(): "fork" | "tree" | "none" {
		return this.settings.doubleEscapeAction ?? SETTINGS_DEFAULTS.doubleEscapeAction;
	}

	setDoubleEscapeAction(action: "fork" | "tree" | "none"): void {
		this.beforeMutation?.();
		this.globalSettings.doubleEscapeAction = action;
		this.markModified("doubleEscapeAction");
		this.save();
	}

	getTreeFilterMode(): "default" | "no-tools" | "user-only" | "labeled-only" | "all" {
		const mode = this.settings.treeFilterMode;
		const valid = ["default", "no-tools", "user-only", "labeled-only", "all"];
		return mode && valid.includes(mode) ? mode : SETTINGS_DEFAULTS.treeFilterMode;
	}

	setTreeFilterMode(mode: "default" | "no-tools" | "user-only" | "labeled-only" | "all"): void {
		this.beforeMutation?.();
		this.globalSettings.treeFilterMode = mode;
		this.markModified("treeFilterMode");
		this.save();
	}

	getShowHardwareCursor(): boolean {
		return this.settings.showHardwareCursor ?? process.env.PI_HARDWARE_CURSOR === "1";
	}

	setShowHardwareCursor(enabled: boolean): void {
		this.beforeMutation?.();
		this.globalSettings.showHardwareCursor = enabled;
		this.markModified("showHardwareCursor");
		this.save();
	}

	getEditorPaddingX(): number {
		return this.settings.editorPaddingX ?? SETTINGS_DEFAULTS.editorPaddingX;
	}

	setEditorPaddingX(padding: number): void {
		this.beforeMutation?.();
		this.globalSettings.editorPaddingX = Math.max(0, Math.min(3, Math.floor(padding)));
		this.markModified("editorPaddingX");
		this.save();
	}

	getOutputPad(): 0 | 1 {
		return this.settings.outputPad === 0 ? 0 : SETTINGS_DEFAULTS.outputPad;
	}

	setOutputPad(padding: 0 | 1): void {
		this.beforeMutation?.();
		this.globalSettings.outputPad = padding;
		this.markModified("outputPad");
		this.save();
	}

	getAutocompleteMaxVisible(): number {
		return this.settings.autocompleteMaxVisible ?? SETTINGS_DEFAULTS.autocompleteMaxVisible;
	}

	setAutocompleteMaxVisible(maxVisible: number): void {
		this.beforeMutation?.();
		this.globalSettings.autocompleteMaxVisible = Math.max(3, Math.min(20, Math.floor(maxVisible)));
		this.markModified("autocompleteMaxVisible");
		this.save();
	}

	getCodeBlockIndent(): string {
		return this.settings.markdown?.codeBlockIndent ?? SETTINGS_DEFAULTS.markdown.codeBlockIndent;
	}

	getMermaidRenderingMode(): MermaidRenderingMode {
		const mode = this.settings.markdown?.mermaid;
		return mode === "off" || mode === "final" ? mode : SETTINGS_DEFAULTS.markdown.mermaid;
	}

	setMermaidRenderingMode(mode: MermaidRenderingMode): void {
		this.beforeMutation?.();
		this.globalSettings.markdown ??= {};
		this.globalSettings.markdown.mermaid = mode;
		this.markModified("markdown", "mermaid");
		this.save();
	}

	getShowLinkUrls(): boolean {
		return this.settings.markdown?.showLinkUrls ?? SETTINGS_DEFAULTS.markdown.showLinkUrls;
	}

	setShowLinkUrls(show: boolean): void {
		this.beforeMutation?.();
		this.globalSettings.markdown ??= {};
		this.globalSettings.markdown.showLinkUrls = show;
		this.markModified("markdown", "showLinkUrls");
		this.save();
	}

	getWarnings(): WarningSettings {
		return { ...(this.settings.warnings ?? {}) };
	}

	setWarnings(warnings: WarningSettings): void {
		this.beforeMutation?.();
		this.globalSettings.warnings = { ...warnings };
		this.markModified("warnings");
		this.save();
	}

	/** Which transcript notices to show, with defaults filled in. */
	getNotices(): Required<NoticeSettings> {
		return { ...SETTINGS_DEFAULTS.notices, ...this.settings.notices };
	}

	/** Show or hide one transcript notice. Writes only that key, so the other notices keep following their defaults. */
	setNotice(key: keyof NoticeSettings, shown: boolean): void {
		this.beforeMutation?.();
		this.globalSettings.notices = { ...this.globalSettings.notices, [key]: shown };
		this.markModified("notices", key);
		this.save();
	}
}
