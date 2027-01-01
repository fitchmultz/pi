import { constants, copyFileSync, existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { basename, join, parse } from "node:path";
import { raceWithAbortSignal } from "../utils/abort.ts";
import { pathsEqual } from "../utils/paths.ts";
import type { AgentSession } from "./agent-session.ts";
import type { AgentSessionRuntimeDiagnostic, AgentSessionServices } from "./agent-session-services.ts";
import type {
	ProjectTrustContext,
	ReplacedSessionContext,
	SessionShutdownEvent,
	SessionStartEvent,
	ShutdownDisposition,
} from "./extensions/index.ts";
import { emitSessionShutdownEvent } from "./extensions/runner.ts";
import { copyJournalImageBlobs, resolveBlobDir, resolveJournalBlobStore } from "./journal-images.ts";
import { settleRuntimeCleanup } from "./runtime-cleanup.ts";
import type { CreateAgentSessionResult } from "./sdk.ts";
import { assertSessionCwdExists, resolveSessionInputPath } from "./session-cwd.ts";
import {
	generateJsonlChunks,
	isCompressedOrJsonSessionFile,
	parseExportedSessionFileAsync,
	parseExportTarget,
	writeExportStream,
} from "./session-export.ts";
import { activeSessionBranch, SessionManager, SessionParentCycleError } from "./session-manager.ts";
import { formatSettingsWriteError, requireSettingsWrites } from "./settings-diagnostics.ts";
import { SessionLifecycle } from "./working-session.ts";

/** Only failures caught before retirement can be reported as a cancelled switch. */
export class InvalidResumeBranchError extends Error {
	constructor(cause: SessionParentCycleError) {
		super(cause.message, { cause });
		this.name = "InvalidResumeBranchError";
	}
}

/** Resolve and cache the target branch while the current runtime can still continue. */
function validateResumeTarget(manager: SessionManager, cwd: string): void {
	try {
		activeSessionBranch(manager);
	} catch (error) {
		if (error instanceof SessionParentCycleError) throw new InvalidResumeBranchError(error);
		throw error;
	}
	assertSessionCwdExists(manager, cwd);
}

/**
 * Result returned by runtime creation.
 *
 * The caller gets the created session, its cwd-bound services, and all
 * diagnostics collected during setup.
 */
export interface CreateAgentSessionRuntimeResult extends CreateAgentSessionResult {
	services: AgentSessionServices;
	diagnostics: AgentSessionRuntimeDiagnostic[];
}

/**
 * Creates a full runtime for a target cwd and session manager.
 *
 * The factory closes over process-global fixed inputs, recreates cwd-bound
 * services for the effective cwd, resolves session options against those
 * services, and finally creates the AgentSession.
 *
 * When a replacement returns a different model runtime, the previous one is
 * disposed (`ModelRuntime.dispose()`) and must not be returned again.
 */
export type CreateAgentSessionRuntimeFactory = (options: {
	cwd: string;
	agentDir: string;
	sessionManager: SessionManager;
	sessionStartEvent?: SessionStartEvent;
	projectTrustContext?: ProjectTrustContext;
}) => Promise<CreateAgentSessionRuntimeResult>;

/**
 * Thrown when /import references a JSONL file path that does not exist.
 */
export class SessionImportFileNotFoundError extends Error {
	readonly filePath: string;

	constructor(filePath: string) {
		super(`File not found: ${filePath}`);
		this.name = "SessionImportFileNotFoundError";
		this.filePath = filePath;
	}
}

function extractUserMessageText(content: string | Array<{ type: string; text?: string }>): string {
	if (typeof content === "string") {
		return content;
	}

	return content
		.filter((part): part is { type: "text"; text: string } => part.type === "text" && typeof part.text === "string")
		.map((part) => part.text)
		.join("");
}

/** A session with its cwd-bound services and setup results; a replacement swaps them together. */
type RuntimeParts = Pick<
	CreateAgentSessionRuntimeResult,
	"session" | "services" | "diagnostics" | "modelFallbackMessage"
>;

/** Torn-down parts retain the journal and credential writes, but receive no further lifecycle events. */
type RuntimeState = { kind: "live" | "tornDown"; parts: RuntimeParts };

type SessionHandoff = (ctx: ReplacedSessionContext) => Promise<void>;

/**
 * How long an ordinary quit waits for the turn it interrupts to settle, so that a tool that ignores
 * cancellation cannot hold the exit. The slowest built-in tool settles about 100 ms after its abort (a
 * killed shell whose output pipe a surviving child still holds, `EXIT_STDIO_GRACE_MS`); the others take
 * a few milliseconds. The whole exit has to fit into the 1000 ms after which `RpcClient.stop()` kills
 * the process.
 */
const QUIT_TURN_SETTLE_MS = 500;

/** Wait for `work`, but no longer than `ms`. Work still running by then finishes on its own. */
async function settleWithin(work: Promise<void>, ms: number): Promise<void> {
	let timer: NodeJS.Timeout | undefined;
	try {
		await Promise.race([
			work,
			new Promise<void>((resolve) => {
				timer = setTimeout(resolve, ms);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Owns the current AgentSession plus its cwd-bound services.
 *
 * Session replacement methods tear down the current runtime first, then create
 * and apply the next runtime. A failed factory leaves the disposed session current,
 * without rollback or repeated lifecycle events. Failures in setup, rebind or
 * withSession leave the newly created session current. The caller handles errors.
 */
export class AgentSessionRuntime {
	private rebindSession?: (session: AgentSession) => Promise<void>;
	private beforeSessionInvalidate?: () => void;
	private state: RuntimeState;
	private readonly lifecycle = new SessionLifecycle(
		(gate) => this.state.kind === "live" && this.session.workingSessionGate === gate,
	);
	private readonly createRuntime: CreateAgentSessionRuntimeFactory;
	/** `type\0message` of every diagnostic takeUnreportedDiagnostics() returned so far. */
	private readonly reportedDiagnosticKeys = new Set<string>();
	/** Pending and failed cleanups of retired runtimes, joined at exit. */
	private readonly retiredCleanups = new Set<Promise<void>>();
	/** Writes from shutdown handlers can fail after it is too late to cancel a replacement. */
	private readonly retiredSettingsDiagnostics: AgentSessionRuntimeDiagnostic[] = [];
	private finalization?: (session: AgentSession) => Promise<void>;
	private strictFinalization = false;

	setFinalization(
		finalization: (session: AgentSession) => Promise<void>,
		options: { strictShutdown?: boolean } = {},
	): void {
		this.finalization = finalization;
		this.strictFinalization = options.strictShutdown ?? false;
	}

	constructor(
		session: AgentSession,
		services: AgentSessionServices,
		createRuntime: CreateAgentSessionRuntimeFactory,
		diagnostics: AgentSessionRuntimeDiagnostic[] = [],
		modelFallbackMessage?: string,
	) {
		this.state = this.live({ session, services, diagnostics, modelFallbackMessage });
		this.createRuntime = createRuntime;
	}

	private live(parts: RuntimeParts): RuntimeState {
		parts.session.workingSessionGate.lifecycle = this.lifecycle;
		return { kind: "live", parts };
	}

	private replaceSession<T>(action: () => Promise<T>): Promise<T | { cancelled: true }> {
		return this.session.workingSessionGate.runTransition(action, () => ({ cancelled: true as const }));
	}

	get services(): AgentSessionServices {
		return this.state.parts.services;
	}

	/** The live session, or after a failed replacement the torn-down one that identifies its saved journal. */
	get session(): AgentSession {
		return this.state.parts.session;
	}

	/** Destination trust prompts outlive the outgoing runner, but never the runtime. */
	get dialogSignal(): AbortSignal {
		return this.state.kind === "live" ? this.session.extensionRunner.uiSignal : this.lifecycle.exitSignal;
	}

	get cwd(): string {
		return this.state.parts.services.cwd;
	}

	get diagnostics(): readonly AgentSessionRuntimeDiagnostic[] {
		return this.state.parts.diagnostics;
	}

	get modelFallbackMessage(): string | undefined {
		return this.state.parts.modelFallbackMessage;
	}

	/**
	 * Return the current runtime's diagnostics that were not reported yet, and mark them reported.
	 *
	 * The host calls this at startup and after each session replacement (/new, /resume, /fork,
	 * import), whose runtime collects its diagnostics again. A diagnostic with the same type and
	 * message as one returned before is left out, so an unchanged settings warning is not repeated
	 * on every replacement.
	 */
	takeUnreportedDiagnostics(): AgentSessionRuntimeDiagnostic[] {
		const current = this.state.parts.diagnostics.filter((diagnostic) => {
			const key = `${diagnostic.type}\0${diagnostic.message}`;
			if (this.reportedDiagnosticKeys.has(key)) return false;
			this.reportedDiagnosticKeys.add(key);
			return true;
		});
		return [...current, ...this.retiredSettingsDiagnostics.splice(0)];
	}

	setRebindSession(rebindSession?: (session: AgentSession) => Promise<void>): void {
		this.rebindSession = rebindSession;
	}

	/**
	 * Set a synchronous callback that runs after `session_shutdown` handlers finish
	 * but before the current session is invalidated.
	 *
	 * This is for host-owned UI teardown that must not yield to the event loop,
	 * such as detaching extension-provided TUI components before the old extension
	 * context becomes stale.
	 */
	setBeforeSessionInvalidate(beforeSessionInvalidate?: () => void): void {
		this.beforeSessionInvalidate = beforeSessionInvalidate;
	}

	private async emitBeforeSwitch(
		reason: "new" | "resume",
		targetSessionFile?: string,
	): Promise<{ cancelled: boolean }> {
		const runner = this.session.extensionRunner;
		if (this.state.kind === "tornDown" || !runner.hasHandlers("session_before_switch")) {
			return { cancelled: false };
		}

		const result = await runner.emit({
			type: "session_before_switch",
			reason,
			targetSessionFile,
		});
		return { cancelled: result?.cancel === true };
	}

	private async emitBeforeFork(
		entryId: string,
		options: { position: "before" | "at" },
	): Promise<{ cancelled: boolean }> {
		const runner = this.session.extensionRunner;
		if (this.state.kind === "tornDown" || !runner.hasHandlers("session_before_fork")) {
			return { cancelled: false };
		}

		const result = await runner.emit({
			type: "session_before_fork",
			entryId,
			...options,
		});
		return { cancelled: result?.cancel === true };
	}

	private async checkSettingsBeforeReplacement(): Promise<void> {
		if (this.state.kind === "live") {
			// Check before creating a destination journal or cancelling the outgoing runner's UI.
			await raceWithAbortSignal(requireSettingsWrites(this.session.settingsManager), this.lifecycle.exitSignal);
		}
	}

	private async teardownCurrent(reason: SessionShutdownEvent["reason"], targetSessionFile?: string): Promise<void> {
		const { kind, parts } = this.state;
		const { session } = parts;
		// Settle any active response first so the aborted turn (including tool
		// results) is persisted to the outgoing session before it is replaced.
		await this.lifecycle.beginChange(session.extensionRunner, () =>
			kind === "live" ? session.abort() : Promise.resolve(),
		);
		if (kind === "tornDown") return;
		await emitSessionShutdownEvent(session.extensionRunner, {
			type: "session_shutdown",
			reason,
			targetSessionFile,
		});
		this.beforeSessionInvalidate?.();
		this.trackRetirement(session.dispose());
		this.state = { kind: "tornDown", parts };
		for (const error of await session.settingsManager.flushWrites()) {
			this.retiredSettingsDiagnostics.push({ type: "warning", message: formatSettingsWriteError(error) });
		}
	}

	private trackRetirement(cleanup: Promise<void> | void): void {
		if (!cleanup) return;
		this.retiredCleanups.add(cleanup);
		// Observe rejection now but keep its promise for the caller awaiting disposal.
		void cleanup.then(
			() => this.retiredCleanups.delete(cleanup),
			() => {},
		);
	}

	private apply(result: CreateAgentSessionRuntimeResult): void {
		const previousModelRuntime = this.services.modelRuntime;
		this.state = this.live(result);
		// A factory may give every session the same model runtime; only a replaced one is retired.
		if (result.services.modelRuntime !== previousModelRuntime) {
			this.trackRetirement(previousModelRuntime.dispose());
		}
	}

	private async finishSessionReplacement(withSession?: SessionHandoff): Promise<void> {
		if (this.rebindSession) {
			await this.rebindSession(this.session);
		}
		// Hosts without extension bindings still need to release disposal before withSession.
		this.lifecycle.finishChange();
		if (withSession && !this.lifecycle.exiting) {
			const { uiSignal } = this.session.extensionRunner;
			try {
				await withSession(this.session.createReplacedSessionContext());
			} catch (error) {
				if (this.lifecycle.exiting && uiSignal.aborted && error === uiSignal.reason) return;
				throw error;
			}
		}
	}

	async switchSession(
		sessionPath: string,
		options?: {
			cwdOverride?: string;
			withSession?: SessionHandoff;
			projectTrustContextFactory?: (cwd: string) => ProjectTrustContext;
		},
	): Promise<{ cancelled: boolean }> {
		return this.replaceSession(() => this._switchSession(sessionPath, options));
	}

	private async _switchSession(
		sessionPath: string,
		options?: {
			cwdOverride?: string;
			withSession?: SessionHandoff;
			projectTrustContextFactory?: (cwd: string) => ProjectTrustContext;
		},
	): Promise<{ cancelled: boolean }> {
		const beforeResult = await this.emitBeforeSwitch("resume", sessionPath);
		if (beforeResult.cancelled) {
			return beforeResult;
		}

		const previousSessionFile = this.session.sessionFile;
		const sessionManager = SessionManager.open(
			sessionPath,
			this.session.sessionManager.getCustomSessionDir(),
			options?.cwdOverride,
			{ agentDir: this.services.agentDir },
		);
		validateResumeTarget(sessionManager, this.cwd);
		await this.checkSettingsBeforeReplacement();
		await this.teardownCurrent("resume", sessionManager.getSessionFile());
		this.apply(
			await this.createRuntime({
				cwd: sessionManager.getCwd(),
				agentDir: this.services.agentDir,
				sessionManager,
				sessionStartEvent: { type: "session_start", reason: "resume", previousSessionFile },
				projectTrustContext: options?.projectTrustContextFactory?.(sessionManager.getCwd()),
			}),
		);
		await this.finishSessionReplacement(options?.withSession);
		return { cancelled: false };
	}

	async newSession(options?: {
		parentSession?: string;
		setup?: (sessionManager: SessionManager) => Promise<void>;
		withSession?: SessionHandoff;
	}): Promise<{ cancelled: boolean }> {
		return this.replaceSession(() => this._newSession(options));
	}

	private async _newSession(options?: {
		parentSession?: string;
		setup?: (sessionManager: SessionManager) => Promise<void>;
		withSession?: SessionHandoff;
	}): Promise<{ cancelled: boolean }> {
		const beforeResult = await this.emitBeforeSwitch("new");
		if (beforeResult.cancelled) {
			return beforeResult;
		}

		await this.checkSettingsBeforeReplacement();
		const previousSessionFile = this.session.sessionFile;
		const sessionDir = this.session.sessionManager.getCustomSessionDir();
		const sessionManager = this.session.sessionManager.isPersisted()
			? SessionManager.create(this.cwd, sessionDir, { agentDir: this.services.agentDir })
			: SessionManager.inMemory(this.cwd, { agentDir: this.services.agentDir });
		if (options?.parentSession) {
			sessionManager.newSession({ parentSession: options.parentSession });
		}

		await this.teardownCurrent("new", sessionManager.getSessionFile());
		this.apply(
			await this.createRuntime({
				cwd: this.cwd,
				agentDir: this.services.agentDir,
				sessionManager,
				sessionStartEvent: { type: "session_start", reason: "new", previousSessionFile },
			}),
		);
		if (options?.setup) {
			const { exitSignal } = this.lifecycle;
			try {
				exitSignal.throwIfAborted();
				const setup = Promise.resolve(options.setup(this.session.sessionManager));
				await raceWithAbortSignal(setup, exitSignal);
			} catch (error) {
				if (!exitSignal.aborted || error !== exitSignal.reason) throw error;
			}
			// The replacement is already installed. Quit can dispose it without refreshing or rebinding.
			if (exitSignal.aborted) return { cancelled: false };
			this.session.refreshContext();
		}
		await this.finishSessionReplacement(options?.withSession);
		return { cancelled: false };
	}

	async fork(
		entryId: string,
		options?: { position?: "before" | "at"; withSession?: SessionHandoff },
	): Promise<{ cancelled: boolean; selectedText?: string }> {
		return this.replaceSession(() => this._fork(entryId, options));
	}

	private async _fork(
		entryId: string,
		options?: { position?: "before" | "at"; withSession?: SessionHandoff },
	): Promise<{ cancelled: boolean; selectedText?: string }> {
		const position = options?.position ?? "before";
		const beforeResult = await this.emitBeforeFork(entryId, { position });
		if (beforeResult.cancelled) {
			return { cancelled: true };
		}
		let targetLeafId: string | null;
		let selectedText: string | undefined;

		const selectedEntry = this.session.sessionManager.getEntry(entryId, { images: "defer" });
		if (!selectedEntry) {
			throw new Error("Invalid entry ID for forking");
		}

		if (position === "at") {
			targetLeafId = selectedEntry.id;
		} else {
			if (selectedEntry.type !== "message" || selectedEntry.message.role !== "user") {
				throw new Error("Invalid entry ID for forking");
			}
			targetLeafId = selectedEntry.parentId;
			selectedText = extractUserMessageText(selectedEntry.message.content);
		}

		await this.checkSettingsBeforeReplacement();
		const previousSessionFile = this.session.sessionFile;
		if (this.session.sessionManager.isPersisted()) {
			const currentSessionFile = this.session.sessionFile;
			if (!currentSessionFile) {
				throw new Error("Persisted session is missing a session file");
			}
			const sessionDir = this.session.sessionManager.getCustomSessionDir();
			if (!targetLeafId) {
				const sessionManager = SessionManager.create(this.cwd, sessionDir, { agentDir: this.services.agentDir });
				sessionManager.newSession({ parentSession: currentSessionFile });
				await this.teardownCurrent("fork", sessionManager.getSessionFile());
				this.apply(
					await this.createRuntime({
						cwd: this.cwd,
						agentDir: this.services.agentDir,
						sessionManager,
						sessionStartEvent: { type: "session_start", reason: "fork", previousSessionFile },
					}),
				);
				await this.finishSessionReplacement(options?.withSession);
				return { cancelled: false, selectedText };
			}

			if (!existsSync(currentSessionFile)) {
				throw new Error("This session has not been saved yet. Send a message before cloning or forking it.");
			}
			// Keep the cwd the session runs in; it differs from the header's after "continue in current cwd".
			const sessionManager = SessionManager.open(currentSessionFile, sessionDir, this.cwd, {
				agentDir: this.services.agentDir,
			});
			const forkedSessionPath = sessionManager.createBranchedSession(targetLeafId);
			if (!forkedSessionPath) {
				throw new Error("Failed to create forked session");
			}
			await this.teardownCurrent("fork", sessionManager.getSessionFile());
			this.apply(
				await this.createRuntime({
					cwd: sessionManager.getCwd(),
					agentDir: this.services.agentDir,
					sessionManager,
					sessionStartEvent: { type: "session_start", reason: "fork", previousSessionFile },
				}),
			);
			await this.finishSessionReplacement(options?.withSession);
			return { cancelled: false, selectedText };
		}

		const sessionManager = this.session.sessionManager;
		await this.teardownCurrent("fork", sessionManager.getSessionFile());
		if (!targetLeafId) {
			sessionManager.newSession({ parentSession: previousSessionFile });
		} else {
			sessionManager.createBranchedSession(targetLeafId);
		}
		this.apply(
			await this.createRuntime({
				cwd: this.cwd,
				agentDir: this.services.agentDir,
				sessionManager,
				sessionStartEvent: { type: "session_start", reason: "fork", previousSessionFile },
			}),
		);
		await this.finishSessionReplacement(options?.withSession);
		return { cancelled: false, selectedText };
	}

	/**
	 * Import a session JSONL file and switch runtime state to the imported session.
	 *
	 * @returns `{ cancelled: true }` on a veto or competing transition, otherwise `{ cancelled: false }`.
	 * @throws {SessionImportFileNotFoundError} When the input path does not exist.
	 * @throws {MissingSessionCwdError} When the imported session cwd cannot be resolved and no override is provided.
	 */
	async importFromJsonl(inputPath: string, cwdOverride?: string): Promise<{ cancelled: boolean }> {
		return this.replaceSession(() => this._importFromJsonl(inputPath, cwdOverride));
	}

	private async _importFromJsonl(inputPath: string, cwdOverride?: string): Promise<{ cancelled: boolean }> {
		const resolvedPath = resolveSessionInputPath(
			inputPath,
			this.session.sessionManager,
			this.cwd,
			this.services.resourceLoader.getEventBus?.(),
		);
		if (!existsSync(resolvedPath)) {
			throw new SessionImportFileNotFoundError(resolvedPath);
		}

		const sessionDir = this.session.sessionManager.getSessionDir();
		const customSessionDir = this.session.sessionManager.getCustomSessionDir();
		const { agentDir } = this.services;
		const needsNormalize = isCompressedOrJsonSessionFile(resolvedPath);
		const targetBase = needsNormalize
			? `${basename(parseExportTarget(resolvedPath).basePath)}.jsonl`
			: basename(resolvedPath);
		let destinationPath = join(sessionDir, targetBase);
		const sourceAlreadyStored = !needsNormalize && pathsEqual(destinationPath, resolvedPath);
		if (!sourceAlreadyStored) {
			const { name, ext } = parse(destinationPath);
			let suffix = 1;
			while (existsSync(destinationPath)) {
				destinationPath = join(sessionDir, `${name}-${suffix++}${ext}`);
			}
		}

		const normalizedEntries = needsNormalize ? await parseExportedSessionFileAsync(resolvedPath) : undefined;
		if (normalizedEntries?.length === 0) {
			throw new Error(`Invalid or empty session file: ${resolvedPath}`);
		}

		const beforeResult = await this.emitBeforeSwitch("resume", destinationPath);
		if (beforeResult.cancelled) {
			return beforeResult;
		}

		await this.checkSettingsBeforeReplacement();
		const previousSessionFile = this.session.sessionFile;
		if (!sourceAlreadyStored) {
			mkdirSync(sessionDir, { recursive: true });
			if (normalizedEntries) {
				await writeExportStream(destinationPath, generateJsonlChunks(normalizedEntries), "none", {
					flags: "wx",
					mode: 0o600,
				});
			} else {
				copyFileSync(resolvedPath, destinationPath, constants.COPYFILE_EXCL);
			}
		}

		let sessionManager: SessionManager;
		try {
			if (!needsNormalize && statSync(destinationPath).size === 0) {
				throw new Error(`Invalid or empty session file: ${resolvedPath}`);
			}
			if (!sourceAlreadyStored && !needsNormalize) {
				copyJournalImageBlobs(
					destinationPath,
					resolveJournalBlobStore(resolvedPath, agentDir),
					resolveBlobDir(destinationPath, agentDir, customSessionDir),
				);
			}
			sessionManager = SessionManager.open(destinationPath, customSessionDir, cwdOverride, { agentDir });
			validateResumeTarget(sessionManager, this.cwd);
		} catch (error) {
			// Only undo our completed copy, never the original or a concurrent creator's file.
			if (!sourceAlreadyStored) rmSync(destinationPath, { force: true });
			throw error;
		}
		await this.teardownCurrent("resume", sessionManager.getSessionFile());
		this.apply(
			await this.createRuntime({
				cwd: sessionManager.getCwd(),
				agentDir: this.services.agentDir,
				sessionManager,
				sessionStartEvent: { type: "session_start", reason: "resume", previousSessionFile },
			}),
		);
		await this.finishSessionReplacement();
		return { cancelled: false };
	}

	/**
	 * Dispose the session for process exit. The active turn is aborted first, so that the results of
	 * the tools it interrupts are saved before the session disconnects (#9124). Strict shutdown and handoff
	 * wait for the turn without a limit; an ordinary quit waits at most {@link QUIT_TURN_SETTLE_MS} and runs
	 * the shutdown handlers meanwhile. Also waits for credential writes in progress: an OAuth refresh
	 * may already have spent the old single-use refresh token, so exiting before the new one is saved
	 * would lose the login (#11692). `disposition` is read when the quit event is built; see
	 * {@link SessionShutdownEvent.disposition}. A torn-down session still runs finalization and
	 * waits for model runtime cleanup, including retired runtimes, without repeating shutdown.
	 */
	async dispose(
		options: { disposition?: () => ShutdownDisposition | undefined; processExiting?: boolean } = {},
	): Promise<void> {
		const disposal = this.lifecycle.beginDisposal();
		if (!disposal) return;
		if (disposal.pending) {
			// Retirement already started. Wait only until the incoming runner can be shut down.
			this.session.extensionRunner.cancelPendingUI();
			await disposal.pending;
		}
		const { kind, parts } = this.state;
		const { session } = parts;
		await session.workingSessionGate.finalExit(async () => {
			let finalized = false;
			try {
				if (kind === "live") {
					const cancellation = session.cancelWorkingSession("Native runtime is exiting");
					session.extensionRunner.cancelPendingUI();
					await cancellation;
					const disposition = options.disposition?.();
					const event: SessionShutdownEvent = {
						type: "session_shutdown",
						reason: "quit",
						...(disposition ? { disposition } : {}),
						...(options.processExiting ? { processExiting: true } : {}),
					};
					if (this.strictFinalization || disposition === "handoff") {
						if (disposition === "handoff") session.abortBash();
						await session.abort();
						if (disposition === "handoff") await session.waitForSettled();
						if (this.strictFinalization) await session.extensionRunner.emitShutdownStrict(event);
						else await emitSessionShutdownEvent(session.extensionRunner, event);
					} else {
						// The handlers run while the turn settles: a tool that ignores cancellation must not
						// delay them, and one that ends when a handler stops its work still gets its result saved.
						const turnSettled = settleWithin(session.abort(), QUIT_TURN_SETTLE_MS);
						await Promise.all([emitSessionShutdownEvent(session.extensionRunner, event), turnSettled]);
					}
				}
				await this.finalization?.(session);
				finalized = true;
			} finally {
				// A cleanup failure must not replace the reason a strict exit could not be certified.
				const cleanup = this.retireOnExit({ kind, parts });
				await (finalized ? cleanup : cleanup.catch(() => {}));
			}
		});
	}

	private async retireOnExit({ kind, parts }: RuntimeState): Promise<void> {
		if (kind === "live") {
			this.beforeSessionInvalidate?.();
			this.trackRetirement(parts.session.dispose());
			this.state = { kind: "tornDown", parts };
		}
		const { modelRuntime, ownsModelRuntime } = parts.services;
		const cleanup = ownsModelRuntime ? modelRuntime.dispose() : modelRuntime.settleCredentialWrites();
		const settling = settleRuntimeCleanup(
			requireSettingsWrites(parts.session.settingsManager),
			cleanup,
			...this.retiredCleanups,
		);
		this.retiredCleanups.clear();
		await settling;
	}
}

/**
 * Create the initial runtime from a runtime factory and initial session target.
 *
 * The same factory is stored on the returned AgentSessionRuntime and reused for
 * later /new, /resume, /fork, and import flows.
 */
export async function createAgentSessionRuntime(
	createRuntime: CreateAgentSessionRuntimeFactory,
	options: {
		cwd: string;
		agentDir: string;
		sessionManager: SessionManager;
		sessionStartEvent?: SessionStartEvent;
	},
): Promise<AgentSessionRuntime> {
	assertSessionCwdExists(options.sessionManager, options.cwd);
	const result = await createRuntime(options);
	return new AgentSessionRuntime(
		result.session,
		result.services,
		createRuntime,
		result.diagnostics,
		result.modelFallbackMessage,
	);
}

export {
	type AgentSessionRuntimeDiagnostic,
	type AgentSessionServices,
	type CreateAgentSessionFromServicesOptions,
	type CreateAgentSessionServicesOptions,
	createAgentSessionFromServices,
	createAgentSessionServices,
} from "./agent-session-services.ts";
