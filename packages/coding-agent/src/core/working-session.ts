import { AsyncLocalStorage } from "node:async_hooks";
import { addAbortListener } from "node:events";
import { writeFileSync } from "node:fs";
import { isDeepStrictEqual, types } from "node:util";
import { copyJson, isJsonValue } from "@earendil-works/chord/json";
import type { AgentMessage, ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { MediaContent, MessageOrigin } from "@earendil-works/pi-ai";
import { ENV_AGENT_DIR, getAgentDir } from "../config.ts";
import { raceWithAbortSignal } from "../utils/abort.ts";
import { assertPrivateFilePath, atomicWriteFileSync } from "../utils/atomic-file.ts";
import { resolvePath } from "../utils/paths.ts";
import { jsonChunks, readJsonFileSync } from "../utils/streaming-file.ts";
import type { ExtensionRunner } from "./extensions/runner.ts";
import type { InputSource } from "./extensions/types.ts";
import { hasDeferredJournalHistory, hydrateJournalHistoryEntry } from "./journal-entries.ts";
import type { BashExecutionMessage, CustomMessage } from "./messages.ts";
import { type SessionEntry, type SessionHeader, SessionManager } from "./session-manager.ts";
import type { Settings, WorkingSessionSettingsLayers } from "./settings-manager.ts";
import type { NormalizedBuildSystemPromptOptions } from "./system-prompt.ts";
import {
	attestWorkingSessionJournal,
	getJournalPreview,
	type HydrateJournalOptions,
	hydrateJournalWorkingSession,
	hydrateJournalWorkingSessionAsync,
	type JournalFileStamp,
	verifyWorkingSessionJournal,
	type WorkingSessionJournal,
} from "./working-session-journal.ts";
import { assertWorkingSessionMemoryShape, assertWorkingSessionShape, isRecord } from "./working-session-validation.ts";

export type { WorkingSessionJournal };
export { attestWorkingSessionJournal };

export type WorkingSessionBoundary = "turn" | "settled";

export type WorkingSessionCompactionInput =
	| {
			kind: "user";
			text: string;
			options: {
				streamingBehavior: "steer" | "followUp";
				attachments?: MediaContent[];
				source?: InputSource;
				origin?: MessageOrigin;
				expandPromptTemplates?: boolean;
				command?: { kind: "expanded"; text: string };
			};
			/** The stored text and media already reflect input hooks and prompt expansion. */
			prepared?: boolean;
			queueOnly?: boolean;
	  }
	| {
			kind: "custom";
			followUp: boolean;
			payload:
				| { kind: "draft"; message: Omit<CustomMessage, "role" | "timestamp"> }
				| { kind: "prepared"; message: CustomMessage };
	  };

/** Complete private state. Executable tools, credentials and callback memory stay with their native owners. */
export interface WorkingSession {
	version: 1;
	createdAt: string;
	boundary: WorkingSessionBoundary;
	/** Legacy restart continuation source, retained for rollback to an older worker. */
	restartMessageSource?: "user" | "shell";
	/** Only for the continuation accompanying a managed restart; not part of subsequent captures. */
	restartMessageOrigin?: MessageOrigin;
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
	/** Ordered input paused after manual compaction, recoverable on the next explicit user prompt. */
	compactionInputs?: WorkingSessionCompactionInput[];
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
	invalidate: (reason: string) => void;
	/** Only valid during this handler dispatch. Other mutation APIs remain guarded. */
	appendEntry: (customType: string, data?: unknown) => void;
}

export interface WorkingSessionReadiness {
	blockers?: string[];
}

type WorkingSessionReadinessHandler =
	| ((event: WorkingSessionSaveEvent) => void)
	| ((event: WorkingSessionSaveEvent) => WorkingSessionReadiness | undefined)
	| ((event: WorkingSessionSaveEvent) => Promise<WorkingSessionReadiness | undefined>)
	| ((event: WorkingSessionSaveEvent) => Promise<void>);

/** SDK/mode owners use the same strict hook as extensions. Unsupported memory waits veto sleep. */
export interface WorkingSessionHost {
	kind: string;
	readiness: WorkingSessionReadinessHandler;
	capture: () => unknown;
	restore: (data: unknown) => void;
}

export interface WorkingSessionHold {
	readonly state: WorkingSession;
	readonly boundary: WorkingSessionBoundary;
	readonly sleepReady: boolean;
	readonly blockers: readonly string[];
	readonly signal: AbortSignal;
	readonly invalidated: AbortSignal;
	assertHeld: () => void;
	release: () => Promise<void>;
}

export type WorkingSessionMemory = Pick<
	WorkingSession,
	| "steering"
	| "followUp"
	| "steeringMode"
	| "followUpMode"
	| "steeringText"
	| "followUpText"
	| "nextTurn"
	| "pendingCustom"
	| "compactionInputs"
	| "pendingBash"
	| "usesDefaultTools"
	| "defaultToolModifiers"
	| "allowedTools"
	| "excludedTools"
	| "activeTools"
	| "pendingTools"
	| "activatedTools"
	| "deactivatedTools"
	| "prompt"
	| "runPrompt"
	| "flags"
	| "launch"
	| "mode"
>;

function assertValidWorkingSessionMemory(value: unknown): asserts value is WorkingSessionMemory {
	assertWorkingSessionMemoryShape(value);
}

function assertValidWorkingSession(value: unknown, wire = false): asserts value is WorkingSession {
	assertWorkingSessionShape(value, wire);
}

function validateWorkingSession(value: unknown, wire = false): WorkingSession {
	const omitEntries = isRecord(value) && value.entries === undefined;
	assertValidWorkingSession(value, wire);
	if (value.journal !== undefined && omitEntries) {
		return { ...value, entries: [] };
	}
	return value;
}

function ownEnumerableDataProperty(
	target: object,
	key: string,
): { present: true; value: unknown } | { present: false } {
	const descriptor = Object.getOwnPropertyDescriptor(target, key);
	if (descriptor === undefined || descriptor.enumerable !== true || !("value" in descriptor)) {
		return { present: false };
	}
	return { present: true, value: descriptor.value };
}

function hydrateOwnDeferredHistory(value: unknown, reportAsJournalDiff = false): void {
	if (!isRecord(value) || types.isProxy(value)) {
		return;
	}
	const entriesProp = ownEnumerableDataProperty(value, "entries");
	if (!entriesProp.present || !Array.isArray(entriesProp.value) || types.isProxy(entriesProp.value)) {
		return;
	}
	const entries = entriesProp.value;
	const journalProp = ownEnumerableDataProperty(value, "journal");
	const hasJournal = journalProp.present && journalProp.value !== undefined;
	for (let i = 0; i < entries.length; i++) {
		const itemProp = ownEnumerableDataProperty(entries, String(i));
		if (!itemProp.present || !isRecord(itemProp.value) || !hasDeferredJournalHistory(itemProp.value)) {
			continue;
		}
		try {
			hydrateJournalHistoryEntry(itemProp.value);
		} catch (error) {
			if (reportAsJournalDiff && hasJournal) {
				throw new Error("Native working session journal differs from saved state; refusing to overwrite it", {
					cause: error,
				});
			}
			throw error;
		}
	}
}

function extractWorkingSessionMemory(state: WorkingSessionMemory): WorkingSessionMemory {
	return {
		steering: state.steering,
		followUp: state.followUp,
		steeringMode: state.steeringMode,
		followUpMode: state.followUpMode,
		steeringText: state.steeringText,
		followUpText: state.followUpText,
		nextTurn: state.nextTurn,
		pendingCustom: state.pendingCustom,
		compactionInputs: state.compactionInputs,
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
}

/** An owned JSON snapshot; executable or lossy values cannot become persistence evidence. */
export function copyWorkingSession(value: unknown): WorkingSession {
	hydrateOwnDeferredHistory(value);
	return validateWorkingSession(copyJson(value, { omitUndefinedProperties: true }));
}

const admittedSnapshots = new WeakSet<WorkingSession>();

function markAdmittedSnapshot(state: WorkingSession): WorkingSession {
	admittedSnapshots.add(state);
	return state;
}

/** Detach and validate only the memory fields of an already-admitted snapshot without walking `entries`. */
export function copyAdmittedWorkingSessionMemory(state: WorkingSession): WorkingSessionMemory {
	const detached = copyJson(extractWorkingSessionMemory(state), { omitUndefinedProperties: true });
	assertValidWorkingSessionMemory(detached);
	return detached;
}

/**
 * Internal startup helper: consumes a one-time non-forgeable admission token minted during snapshot
 * admission to avoid re-walking `entries`, falling back to full validation for any other value.
 */
export function takeAdmittedWorkingSessionMemory(state: WorkingSession): WorkingSessionMemory {
	if (admittedSnapshots.delete(state)) {
		return copyAdmittedWorkingSessionMemory(state);
	}
	return copyWorkingSessionMemory(state);
}

/** Validate the complete snapshot, then detach only the memory retained by AgentSession. */
export function copyWorkingSessionMemory(value: unknown): WorkingSessionMemory {
	hydrateOwnDeferredHistory(value);
	// Proxies need the existing descriptor copy before schema reads.
	const plain = isJsonValue(value, {
		omitUndefinedProperties: true,
		validateContainer: (container) => !types.isProxy(container),
	});
	const state = plain ? validateWorkingSession(value) : copyWorkingSession(value);
	const memory = extractWorkingSessionMemory(state);
	if (!plain) {
		return memory;
	}
	const detached = copyJson(memory, { omitUndefinedProperties: true });
	assertValidWorkingSessionMemory(detached);
	return detached;
}

const verifiedJournalFiles = new WeakMap<WorkingSession, JournalFileStamp>();

type SyncHydrateOptions = Pick<HydrateJournalOptions, "agentDir" | "fallbackAgentDir" | "deferHistory">;

function hydrateIfAttested(state: WorkingSession, options?: SyncHydrateOptions): WorkingSession {
	const hydrated = hydrateJournalWorkingSession(state, options);
	if (!hydrated) {
		return state;
	}
	const result: WorkingSession = { ...state, entries: hydrated.entries };
	verifiedJournalFiles.set(result, hydrated.file);
	return markAdmittedSnapshot(result);
}

async function hydrateIfAttestedAsync(state: WorkingSession, options?: HydrateJournalOptions): Promise<WorkingSession> {
	const hydrated = await hydrateJournalWorkingSessionAsync(state, options);
	if (!hydrated) {
		return state;
	}
	const result: WorkingSession = { ...state, entries: hydrated.entries };
	verifiedJournalFiles.set(result, hydrated.file);
	return markAdmittedSnapshot(result);
}

function verifyIfPresent(
	state: WorkingSession,
	options?: Pick<HydrateJournalOptions, "agentDir" | "fallbackAgentDir">,
): WorkingSession {
	const file = verifyWorkingSessionJournal(state, options);
	if (file) {
		verifiedJournalFiles.set(state, file);
	}
	return state;
}

function admitWorkingSessionJournal(state: WorkingSession, options?: SyncHydrateOptions): WorkingSession {
	return state.journal ? hydrateIfAttested(state, options) : markAdmittedSnapshot(verifyIfPresent(state, options));
}

/** Parsed trees are already private; reject non-finite JSON numbers without cloning them again. */
export function parseWorkingSession(text: string): WorkingSession {
	const value: unknown = JSON.parse(text);
	if (!isJsonValue(value)) {
		throw new TypeError("Value contains a non-finite number and is not strict JSON");
	}
	return markAdmittedSnapshot(hydrateIfAttested(validateWorkingSession(value, true)));
}

export function readWorkingSession(path: string, options?: SyncHydrateOptions): WorkingSession {
	// The parser constructs private JSON containers and rejects surviving non-finite numbers.
	return markAdmittedSnapshot(hydrateIfAttested(validateWorkingSession(readJsonFileSync(path), true), options));
}

export async function readWorkingSessionAsync(path: string, options?: HydrateJournalOptions): Promise<WorkingSession> {
	return markAdmittedSnapshot(
		await hydrateIfAttestedAsync(validateWorkingSession(readJsonFileSync(path), true), options),
	);
}

/** Read-only admission must precede services, discovery and extension factories. */
export function resolveWorkingSession(
	input: WorkingSession | string | undefined,
	options?: SyncHydrateOptions,
): WorkingSession | undefined {
	if (input === undefined) {
		return undefined;
	}
	if (typeof input === "string") {
		const state = readWorkingSession(input, options);
		return state.journal ? state : markAdmittedSnapshot(verifyIfPresent(state, options));
	}
	return admitWorkingSessionJournal(copyWorkingSession(input), options);
}

/** Async read-only admission that yields during huge journal hydration so IPC startup progress flushes. */
export async function resolveWorkingSessionAsync(
	input: WorkingSession | string | undefined,
	options?: HydrateJournalOptions,
): Promise<WorkingSession | undefined> {
	if (input === undefined) {
		return undefined;
	}
	if (typeof input === "string") {
		const state = await readWorkingSessionAsync(input, options);
		return state.journal ? state : markAdmittedSnapshot(verifyIfPresent(state, options));
	}
	const copy = copyWorkingSession(input);
	return copy.journal ? hydrateIfAttestedAsync(copy, options) : markAdmittedSnapshot(verifyIfPresent(copy, options));
}

/** Trusted preparation hint, not journal admission or a proof of arbitrary host memory. */
export function workingSessionResourcesMatch(
	state: WorkingSession,
	prepared: Pick<WorkingSession, "cwd" | "launch" | "settings" | "settingsLayers" | "flags"> | undefined,
): boolean {
	if (!prepared) {
		return false;
	}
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

function writeWorkingSessionFile(path: string, saved: WorkingSession): void {
	assertPrivateFilePath(path);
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

export function writeWorkingSession(path: string, state: WorkingSession): void {
	writeWorkingSessionFile(path, copyWorkingSession(state));
}

/** Internal write path for callers that already own a freshly cloned and validated WorkingSession. */
export function writeOwnedWorkingSession(path: string, state: WorkingSession): void {
	writeWorkingSessionFile(path, state);
}

/** Recheck the live journal immediately before the native manager can materialize it. */
export function openWorkingSession(state: WorkingSession, agentDir?: string): SessionManager {
	hydrateOwnDeferredHistory(state, true);
	const copy = copyWorkingSession(state);
	const envAgentDir = process.env[ENV_AGENT_DIR];
	const effectiveAgentDir =
		agentDir ?? (envAgentDir !== undefined && envAgentDir.length > 0 ? getAgentDir() : copy.launch?.agentDir);
	return openAdmittedWorkingSession(
		admitWorkingSessionJournal(copy, { agentDir: effectiveAgentDir, deferHistory: true }),
		agentDir,
	);
}

/** Internal startup path: the caller owns the snapshot and has already compared its journal. */
export function openAdmittedWorkingSession(saved: WorkingSession, agentDir?: string): SessionManager {
	const envAgentDir = process.env[ENV_AGENT_DIR];
	const effectiveAgentDir =
		agentDir ?? (envAgentDir !== undefined && envAgentDir.length > 0 ? undefined : saved.launch?.agentDir);
	return SessionManager.fromWorkingSession(
		saved.cwd,
		saved.usesDefaultSessionDir === true ? undefined : saved.sessionDir,
		saved.sessionFile,
		[saved.header, ...saved.entries.map(getJournalPreview)],
		saved.leafId,
		effectiveAgentDir,
		verifiedJournalFiles.get(saved),
	);
}

/** One granted save. Invalidation makes the snapshot unusable but keeps it reserved until release. */
class WorkingSessionReservation {
	private readonly releaseBarrier = Promise.withResolvers<undefined>();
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
		if (this.invalidated.aborted) {
			return;
		}
		// The filesystem guard must change before an incompatible admission returns.
		this.onInvalidate?.(reason);
		this.invalidation.abort(new Error(reason));
	}

	/** Run one save-hook journal append; the writer expires when preparation ends or on release. */
	append<T>(action: () => T): T {
		if (this.phase !== "preparing") {
			throw new Error("Working session save writer expired");
		}
		this.phase = "appending";
		try {
			return action();
		} finally {
			this.phase = "preparing";
		}
	}

	endPreparation(): void {
		if (this.phase === "preparing") {
			this.phase = "prepared";
		}
	}

	assertHeld(): void {
		if (this.phase === "released") {
			throw new Error("Native working session released");
		}
		this.invalidated.throwIfAborted();
	}

	/** Free the gate before abort listeners resume native work. */
	async release(): Promise<void> {
		if (this.phase === "released") {
			return;
		}
		this.phase = "released";
		this.releaseBarrier.resolve(undefined);
		this.onRelease();
		this.lifetime.abort();
	}
}

/** Observe an async notification listener without swallowing or altering Node's native unhandledRejection handling. */
function observeAsyncCallback(promise: Promise<unknown>, finish: () => void): Promise<unknown> {
	return promise.finally(finish);
}

/** One owner across a runtime's outgoing and incoming sessions. Competing commands never wait. */
export class SessionLifecycle {
	private owner?: { key: symbol; change?: PromiseWithResolvers<undefined> & { retiring: ExtensionRunner } };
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

	acquire(): { key: symbol; release: () => void } | undefined {
		if (!this.available) {
			return undefined;
		}
		const key = Symbol();
		this.owner = { key };
		return {
			key,
			release: () => {
				if (this.owner?.key !== key) {
					return;
				}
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
		if (!this.owner) {
			throw new Error("Session lifecycle change requires an active owner");
		}
		this.owner.change = { retiring, ...Promise.withResolvers<undefined>() };
	}

	/** Rebinding the retiring runner during its own shutdown cannot release the incoming runner's wait. */
	finishChange(bound?: ExtensionRunner): void {
		if (!this.owner?.change || this.owner.change.retiring === bound) {
			return;
		}
		this.owner.change.resolve(undefined);
		this.owner.change = undefined;
	}

	owns(key: symbol): boolean {
		return !this.exiting && this.owner?.key === key;
	}

	close(): void {
		this.exit.abort();
	}

	/** Close admission immediately and join any change to the session or runner being disposed. */
	beginDisposal(): { pending?: Promise<undefined> } | undefined {
		if (this.disposing) {
			return undefined;
		}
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
		if (!this.held || this.held.appending) {
			return;
		}
		this.invalidate("Native input or mutation during save");
		throw new Error("Native working session is reserved for saving; retry after release");
	};

	/** Check the runner that received the input, even if reload installed another during preflight. */
	admitTurn(runner: ExtensionRunner): void {
		if (this.lifecycle.exiting) {
			throw new Error("Native runtime is exiting; new turns are not admitted");
		}
		if (runner.isRetiring) {
			throw new Error("Session is changing; new turns and compaction are not admitted");
		}
	}

	/** Only the host that acquired admission can pass its key to a nested core operation. */
	async runTransition<T, R>(action: (key: symbol) => Promise<T>, declined: () => R, key?: symbol): Promise<T | R> {
		if (key !== undefined) {
			return this.lifecycle.owns(key) ? action(key) : declined();
		}
		const owner = this.lifecycle.acquire();
		if (!owner) {
			return declined();
		}
		try {
			return await this.run(() => action(owner.key));
		} catch (error) {
			if (this.lifecycle.exiting && error === this.lifecycle.exitSignal.reason) {
				return declined();
			}
			throw error;
		} finally {
			owner.release();
		}
	}

	/** Exclude the calling command or handler, but not concurrent work such as compaction startup. */
	tryBeginShutdown(): boolean {
		const lifecycle = this.lifecycle;
		if (!lifecycle.available || this.held || lifecycle.isCurrent?.(this) !== true) {
			return false;
		}
		const caller = activityStack.getStore();
		for (const activity of this.activity) {
			if (caller?.includes(activity) !== true) {
				return false;
			}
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
		if (this.held) {
			throw new Error("Native working session already reserved");
		}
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
		if (lifetime?.aborted === true) {
			return action();
		}
		const activity = { foreground: false };
		this.activity.add(activity);
		const finish = () => {
			if (this.activity.delete(activity)) {
				this.onIdle?.();
			}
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
			if (result instanceof Promise) {
				observeAsyncCallback(result, finish);
			} else {
				finish();
			}
		} catch (error) {
			finish();
			throw error;
		}
	}

	foreground(): () => void {
		const entries = (activityStack.getStore() ?? [])
			.filter((activity) => this.activity.has(activity))
			.map((activity) => ({ activity, previous: activity.foreground }));
		for (const entry of entries) {
			entry.activity.foreground = true;
		}
		return () => {
			for (const entry of entries) {
				entry.activity.foreground = entry.previous;
			}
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
