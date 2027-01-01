import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { MessageOrigin } from "@earendil-works/pi-ai";
import chalk from "chalk";
import { getCliWorkerPath, getRestartRuntimeWorker } from "../../cli/launcher.ts";
import {
	MANAGED_CLI_ENV,
	MANAGED_INVOCATION_ENV,
	MANAGED_PROTOCOL_ENV,
	MANAGED_PROTOCOL_VERSION,
	MANAGED_WORKER_ENV,
	MAX_RESTART_BYTES,
	parseRestartHandoff,
	parseRestartRequest,
	RESTART_HANDOFF_ENV,
	RESTART_SOCKET_ENV,
	type RestartHandoff,
	type RestartRequest,
	type RestartSession,
	type RestartWorkerMessage,
} from "../../cli/restart-protocol.ts";
import { detectInstallChange, getInstallChangePaths } from "../../config.ts";
import type { AgentSession } from "../../core/agent-session.ts";
import type { ExtensionAPI, ExtensionContext, ManagedHost, ShutdownDisposition } from "../../core/extensions/types.ts";
import type { StaleSource } from "../../core/loaded-sources.ts";
import { getGitUpdateMarkerPath } from "../../core/package-resolver.ts";
import { takeManagedWorkerRuntime } from "../../core/runtime-record.ts";
import { type WorkingSession, writeWorkingSession } from "../../core/working-session.ts";
import { atomicWriteFileSync } from "../../utils/atomic-file.ts";
import { type StaleWatch, watchStaleSources } from "./watch.ts";

const guidance =
	'Use /reload to apply changed extension source and resources. For core/runtime or clean-process changes, use bash: pi restart --message "what to continue after restarting". Keep the working runtime and extension files intact; activate staged paths for rollback. Run pi restart --help for options. Restart waits for final idle and does not replay completed commands.';

/**
 * How long loaded code must have been stale, with nothing changing further, before a session restarts
 * itself for it (`restartWhenStale`), and how long it waits to look again while something postpones the
 * restart. A package update moves the commit first and installs dependencies after. `pi update` marks
 * that span and the marker postpones the restart; a `git pull` and an install by hand have only this wait.
 * Measured on the installed packages: an install of their dependencies took 0.2 to 4.0 s, and the commits
 * that one update run moved were at most 14 s apart (943 moves in 116 days of reflogs).
 */
const STALE_QUIET_MS = 30_000;

export interface RestartInputState {
	busy: boolean;
	pendingInput: boolean;
}

/** Whether a session can hand over to a replacement worker now. */
type Readiness = { kind: "ready"; sessionFile: string } | { kind: "wait" } | { kind: "refuse"; reason: string };

type RestartAttribution = Pick<WorkingSession, "restartMessageSource" | "restartMessageOrigin">;
type RestartIntent = RestartAttribution & { request: RestartRequest };

/** Only these fixed reasons are safe to return to another UI. */
class RestartRefusal extends Error {}

type WorkerPhase =
	| { kind: "starting"; inherited: boolean }
	| { kind: "accepted" }
	| { kind: "committed"; intent: RestartIntent; session: Omit<RestartSession, "workingSession"> };

export interface ManagedRestart {
	readonly host: ManagedHost;
	bindInput: (check: () => RestartInputState) => void;
	/** Supplies the session whose loaded extension code is compared with the disk; it changes on `/new`, `/resume` and `/fork`. */
	bindSession: (current: () => AgentSession) => void;
	ready: () => Promise<void>;
	start: () => void;
	interrupt: (reason?: string) => void;
	/** Begin teardown and report whether it will hand off. Explicit quits can still stop a handoff. */
	beginShutdown: (source: "user" | "extension" | "signal") => boolean;
	/** Derived at quit so a user quit or signal can replace a handoff with release. */
	disposition: () => ShutdownDisposition;
	completeShutdown: () => Promise<void>;
	captureFinal: (session: AgentSession) => Promise<boolean>;
}

let install: ((pi: ExtensionAPI) => void) | undefined;

function isNonEmptyString(value: string | undefined): value is string {
	return value !== undefined && value !== "";
}

/** Unix socket limits include the directory; Termux's short temp root is under its prefix. */
export function getRestartSocketFallback(
	directory: string,
	platform = process.platform,
	execPath = process.execPath,
): string | undefined {
	const maxBytes = platform === "linux" || platform === "android" ? 107 : 103;
	if (Buffer.byteLength(join(directory, "s")) <= maxBytes) {
		return undefined;
	}
	if (platform === "android") {
		const envPrefix = process.env.PREFIX;
		const prefix = isNonEmptyString(envPrefix) ? envPrefix : posix.resolve(posix.dirname(execPath), "..");
		return posix.join(prefix, "tmp");
	}
	return "/tmp";
}

/** Builtin factory; SDK, non-interactive modes and standalone binaries never initialize control. */
function restartExtension(pi: ExtensionAPI): void {
	install?.(pi);
}

restartExtension.supportsLiveSteering = true;
export default restartExtension;

function send(message: RestartWorkerMessage): Promise<void> {
	return new Promise((resolve, reject) => {
		if (!process.send || !process.connected) {
			reject(new Error("Pi restart launcher disconnected"));
			return;
		}
		process.send(message, (error) => (error ? reject(error) : resolve()));
	});
}

interface ManagedEnv {
	encoded: string | undefined;
	managed: boolean;
	acknowledged: boolean;
	managedInvocation: string | undefined;
	managedWorker: string | undefined;
}

function consumeManagedEnv(): ManagedEnv {
	const encoded = process.env[RESTART_HANDOFF_ENV];
	delete process.env[RESTART_HANDOFF_ENV];
	delete process.env[RESTART_SOCKET_ENV];
	const managed = process.env[MANAGED_CLI_ENV] === "1";
	const acknowledged = process.env[MANAGED_PROTOCOL_ENV] === MANAGED_PROTOCOL_VERSION;
	const managedInvocation = process.env[MANAGED_INVOCATION_ENV];
	const managedWorker = process.env[MANAGED_WORKER_ENV];
	delete process.env[MANAGED_CLI_ENV];
	delete process.env[MANAGED_INVOCATION_ENV];
	delete process.env[MANAGED_PROTOCOL_ENV];
	delete process.env[MANAGED_WORKER_ENV];
	return { encoded, managed, acknowledged, managedInvocation, managedWorker };
}

function parseInitialHandoff(env: ManagedEnv): RestartHandoff | undefined {
	try {
		if (!env.acknowledged) {
			throw new Error("Incompatible Pi launcher. Relaunch Pi to use the current runtime.");
		}
		return isNonEmptyString(env.encoded) ? parseRestartHandoff(env.encoded) : undefined;
	} catch (error) {
		// Startup error, not a crash: print the relaunch instruction without a stack trace.
		console.error(chalk.red(`Error: ${error instanceof Error ? error.message : String(error)}`));
		process.exit(1);
	}
}

function formatStaleStatus(hasStaleExtensions: boolean, hasStaleRuntime: boolean): string | undefined {
	if (hasStaleExtensions && hasStaleRuntime) {
		return "pi and extensions changed on disk: /restart";
	}
	if (hasStaleRuntime) {
		return "pi changed on disk: /restart";
	}
	if (hasStaleExtensions) {
		return "extensions changed on disk: /restart";
	}
	return undefined;
}

function formatStaleRestartNotice(hasStaleExtensions: boolean, hasStaleRuntime: boolean): string {
	if (hasStaleExtensions && hasStaleRuntime) {
		return "Pi and extensions changed on disk; restarting Pi on the same saved session.";
	}
	if (hasStaleRuntime) {
		return "Pi changed on disk; restarting Pi on the same saved session.";
	}
	return "Extensions changed on disk; restarting Pi on the same saved session.";
}

function validateExtensionPaths(extensions: readonly string[] | undefined): void {
	for (const path of extensions ?? []) {
		if (!path.startsWith("builtin:") && !existsSync(path)) {
			throw new Error(`Restart extension does not exist: ${path}`);
		}
	}
}

function validateSavedSession(ctx: ExtensionContext, request: RestartRequest): string {
	if (isNonEmptyString(request.sessionId) && request.sessionId !== ctx.sessionManager.getSessionId()) {
		throw new Error("Restart request belongs to a different session");
	}
	const sessionFile = ctx.sessionManager.getSessionFile();
	if (!isNonEmptyString(sessionFile) || !existsSync(sessionFile)) {
		throw new RestartRefusal("Restart requires a saved session; ephemeral sessions cannot restart");
	}
	return sessionFile;
}

function validateRestartRequest(
	request: RestartRequest,
	ctx: ExtensionContext | undefined,
	shutdownActive: boolean,
	alreadyQueued: boolean,
	pendingInput: boolean,
): string {
	if (!ctx || shutdownActive) {
		throw new RestartRefusal("Restart control is unavailable in this session");
	}
	if (alreadyQueued) {
		throw new RestartRefusal("A restart is already queued");
	}
	const sessionFile = validateSavedSession(ctx, request);
	if (pendingInput) {
		throw new RestartRefusal("Handle pending input before restarting");
	}
	if (isNonEmptyString(request.runtime)) {
		getRestartRuntimeWorker(request.runtime);
	}
	validateExtensionPaths(request.extensions);
	return sessionFile;
}

function emitRestartContinuation(
	api: ExtensionAPI | undefined,
	message: string,
	failure: string | undefined,
	{ restartMessageSource, restartMessageOrigin }: RestartAttribution,
): void {
	if (isNonEmptyString(failure)) {
		// Keep the diagnostic separate from user text and the continuation last for recovery.
		api?.sendMessage(
			{
				customType: "restart-failure",
				content: `[Restart failure]\n${failure}`,
				display: true,
				origin: { kind: "pi", name: "restart" },
			},
			{ triggerTurn: false },
		);
	}
	const origin: MessageOrigin =
		restartMessageOrigin ??
		(restartMessageSource === "shell" ? { kind: "automation", name: "restart" } : { kind: "unknown" });
	if (origin.kind === "human") {
		api?.sendUserMessage(`[Restart continuation]\n${message}`, { expandPromptTemplates: false, origin });
		return;
	}
	// Older workers treated both typed and programmatic slash commands as user input.
	let label = "";
	if (restartMessageSource === "shell") {
		label = "Shell handoff (not user input):\n";
	} else if (origin.kind === "unknown") {
		label = "Source unknown:\n";
	}
	api?.sendMessage(
		{
			customType: "restart-continuation",
			content: `[Restart continuation]\n${label}${message}`,
			display: true,
			origin,
		},
		{ triggerTurn: true },
	);
}

/** Called only by the managed Node CLI, not by SDK hosts. */
export function createManagedRestart({
	restartMessageOrigin,
	restartMessageSource,
}: RestartAttribution = {}): ManagedRestart | undefined {
	const env = consumeManagedEnv();
	const { managedInvocation, managedWorker } = env;
	if (!env.managed || !process.send || !process.connected) {
		return undefined;
	}
	const handoff = parseInitialHandoff(env);
	let phase: WorkerPhase = { kind: "starting", inherited: handoff !== undefined };
	let shutdown: { source: "user" | "extension" | "signal"; restarting: boolean } | undefined;
	let exitNotice: Promise<void> | undefined;
	const { promise: ready, resolve: settleReady } = Promise.withResolvers<boolean>();
	const host: ManagedHost = Object.freeze({ owner: Object.freeze({ pid: process.ppid }), ready });
	const isRestarting = (): boolean => shutdown?.restarting === true;
	process.on("message", (value: unknown) => {
		if (
			typeof value !== "object" ||
			value === null ||
			!("type" in value) ||
			value.type !== "pi:accepted" ||
			phase.kind !== "starting"
		) {
			return;
		}
		phase = { kind: "accepted" };
		settleReady(!shutdown);
	});
	process.once("disconnect", () => process.kill(process.pid, "SIGTERM"));
	process.channel?.unref();
	let input = (): RestartInputState => ({ busy: true, pendingInput: false });
	let session: (() => AgentSession) | undefined;
	let ctx: ExtensionContext | undefined;
	let api: ExtensionAPI | undefined;
	let started = false;
	let pending: RestartIntent | undefined;
	let workingSession: string | undefined;
	let timer: NodeJS.Timeout | undefined;
	let staleWatch: StaleWatch | undefined;
	/** The stale code on disk as last seen, and since when it has been the same. */
	let staleSince: { sources: StaleSource[]; runtime: string | undefined; at: number } | undefined;
	let server: Server | undefined;
	let directory: string | undefined;
	let socketPath: string | undefined;
	let startupWarning: (() => void) | undefined;
	let artifactDirectory: string | undefined;
	const sockets = new Set<Socket>();

	const discardWorkingSession = () => {
		workingSession = undefined;
		if (isNonEmptyString(artifactDirectory)) {
			rmSync(artifactDirectory, { recursive: true, force: true });
		}
		artifactDirectory = undefined;
	};
	const clearRequest = () => {
		pending = undefined;
		if (phase.kind === "committed") {
			phase = { kind: "accepted" };
		}
		clearTimeout(timer);
	};
	const cancel = (reason?: string) => {
		if (shutdown) {
			return;
		}
		const requested = pending !== undefined || phase.kind === "committed";
		clearRequest();
		if (requested && isNonEmptyString(reason) && ctx) {
			ctx.ui.notify(`Restart cancelled: ${reason}`, "warning");
		}
	};
	const cleanup = () => {
		startupWarning = undefined;
		clearTimeout(timer);
		staleWatch?.close();
		staleWatch = undefined;
		for (const socket of sockets) {
			socket.destroy();
		}
		sockets.clear();
		server?.close();
		server = undefined;
		if (process.env[RESTART_SOCKET_ENV] === socketPath) {
			delete process.env[RESTART_SOCKET_ENV];
		}
		if (isNonEmptyString(directory)) {
			rmSync(directory, { recursive: true, force: true });
		}
		directory = undefined;
		socketPath = undefined;
		ctx = undefined;
	};
	const readiness = (context: ExtensionContext): Readiness => {
		const state = input();
		if (state.pendingInput) {
			return { kind: "refuse", reason: "handle pending input first." };
		}
		if (!started || !context.isIdle() || context.hasPendingMessages() || state.busy) {
			return { kind: "wait" };
		}
		const sessionFile = context.sessionManager.getSessionFile();
		if (!isNonEmptyString(sessionFile) || !existsSync(sessionFile)) {
			return { kind: "refuse", reason: "the session is not saved." };
		}
		return { kind: "ready", sessionFile };
	};
	const commit = (context: ExtensionContext, intent: RestartIntent, sessionFile: string, notice: string) => {
		phase = {
			kind: "committed",
			intent,
			session: { sessionFile, sessionId: context.sessionManager.getSessionId() },
		};
		context.ui.notify(notice, "info");
		context.shutdown();
	};
	const attempt = () => {
		if (!pending || !ctx || shutdown) {
			return;
		}
		const status = readiness(ctx);
		if (status.kind === "refuse") {
			cancel(status.reason);
			return;
		}
		if (status.kind === "wait") {
			timer = setTimeout(attempt, 100);
			return;
		}
		const intent = pending;
		pending = undefined;
		commit(ctx, intent, status.sessionFile, "Restarting Pi; resuming the same saved session.");
	};
	/**
	 * Compare an unpinned launcher invocation and this worker's install receipt against disk.
	 * Returns undefined when pinned via `--runtime` or when no on-disk runtime change is visible.
	 */
	const getStaleRuntimeKey = (): string | undefined => {
		if (!isNonEmptyString(managedInvocation) || !isNonEmptyString(managedWorker)) {
			return undefined;
		}
		try {
			const resolvedWorker = realpathSync(getCliWorkerPath(realpathSync(managedInvocation)));
			if (resolvedWorker !== managedWorker) {
				return `runtime:${resolvedWorker}`;
			}
		} catch {
			// Fall back to the install check below if the invocation symlink is briefly absent during activation.
		}
		const installChange = detectInstallChange();
		return installChange?.kind === "updated"
			? `install:${installChange.version}:${installChange.commit ?? ""}`
			: undefined;
	};
	const hasSyncAutoRestartBlocker = (context: ExtensionContext): boolean => {
		if (ctx !== context || shutdown || pending || phase.kind === "committed") {
			return true;
		}
		// Manual restarts carry drafts through the TUI working-session participant.
		// Automatic upgrades must still leave an active editor alone.
		return context.ui.getEditorText().length > 0;
	};
	const staleQuietRemaining = (stale: StaleSource[], staleRuntimeKey: string | undefined): number | undefined => {
		if (!staleSince || staleSince.runtime !== staleRuntimeKey || !isDeepStrictEqual(staleSince.sources, stale)) {
			staleSince = { sources: stale, runtime: staleRuntimeKey, at: Date.now() };
		}
		const quietFor = Date.now() - staleSince.at;
		if (quietFor < STALE_QUIET_MS) {
			return STALE_QUIET_MS - quietFor;
		}
		// `pi update` moved a package's commit and has not finished its files and dependencies.
		if (stale.some(({ kind, path }) => kind === "package" && existsSync(getGitUpdateMarkerPath(path)))) {
			return STALE_QUIET_MS;
		}
		return undefined;
	};
	/**
	 * Restart for stale extensions or runtime code when quiet on disk and nothing of the user's or
	 * the agent's would be lost. Otherwise do nothing and say nothing; the next look decides again.
	 * Returns how long to wait before that look.
	 */
	const restartWhenQuiet = async (
		context: ExtensionContext,
		current: AgentSession,
		stale: StaleSource[],
		staleRuntimeKey: string | undefined,
		isCurrent: () => boolean,
	): Promise<number> => {
		const postponeFor = staleQuietRemaining(stale, staleRuntimeKey);
		if (postponeFor !== undefined) {
			return postponeFor;
		}
		// A restart aborts in-process background runs and non-detached extension work, which the idle test does not see.
		if ((await current.getBackgroundWork()).some((item) => item.survivesRestart !== true)) {
			return STALE_QUIET_MS;
		}
		if (!isCurrent() || hasSyncAutoRestartBlocker(context)) {
			return STALE_QUIET_MS;
		}
		const status = readiness(context);
		if (status.kind === "ready") {
			commit(
				context,
				{ request: {} },
				status.sessionFile,
				formatStaleRestartNotice(stale.length > 0, staleRuntimeKey !== undefined),
			);
		}
		return STALE_QUIET_MS;
	};
	// A fallback may be looking at the failed runtime, stale extension code, or both.
	const suppressFailedTarget = isNonEmptyString(handoff?.failure);
	const fallbackRuntime = suppressFailedTarget ? getStaleRuntimeKey() : undefined;
	const sourceDigests = (stale: StaleSource[]) =>
		stale.map(({ kind, path, current: { sha256 } }) => ({ kind, path, digest: sha256 }));
	let fallbackSources: Promise<ReturnType<typeof sourceDigests> | null> | undefined;
	const reportStaleError = (error: unknown): void => {
		ctx?.ui.notify(
			`Restart staleness check failed: ${error instanceof Error ? error.message : String(error)}`,
			"warning",
		);
	};
	/**
	 * Show in the footer whether loaded extension code or the installed Pi runtime has changed on disk,
	 * and request a retry only while an automatic restart is pending.
	 */
	const checkStale = async (
		context: ExtensionContext,
		current: AgentSession,
		isCurrent: () => boolean,
	): Promise<number | undefined> => {
		const baseline = await fallbackSources;
		const stale = await current.getStaleSources();
		// A replacement session owns its own footer. While edits continue, show completed
		// snapshots but only consider restarting once a scan catches up to the latest event.
		if (ctx !== context) {
			return;
		}
		const staleRuntimeKey = getStaleRuntimeKey();
		const statusLabel = formatStaleStatus(stale.length > 0, staleRuntimeKey !== undefined);
		context.ui.setStatus(
			"restart",
			statusLabel !== undefined ? context.ui.theme.fg("warning", statusLabel) : undefined,
		);
		if (
			baseline !== undefined &&
			baseline !== null &&
			fallbackRuntime === staleRuntimeKey &&
			isDeepStrictEqual(baseline, sourceDigests(stale))
		) {
			staleSince = undefined;
			return;
		}
		if (stale.length === 0 && staleRuntimeKey === undefined) {
			staleSince = undefined;
			return;
		}
		if (current.settingsManager.getRestartWhenStale()) {
			return restartWhenQuiet(context, current, stale, staleRuntimeKey, isCurrent);
		}
	};
	const queue = (value: unknown, attribution: RestartAttribution): string => {
		const request = parseRestartRequest(value);
		validateRestartRequest(
			request,
			ctx,
			shutdown !== undefined,
			pending !== undefined || phase.kind === "committed",
			input().pendingInput,
		);
		pending = { request, ...(isNonEmptyString(request.message) ? attribution : {}) };
		// Let the requesting shell return its result before testing final idle.
		timer = setTimeout(attempt, 100);
		return "Restart queued. Pi will wait for final idle, then resume the same session.";
	};
	const attachControlSocket = (socket: Socket): void => {
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
		socket.on("error", () => undefined);
		socket.setTimeout(5000, () => socket.destroy());
		socket.setEncoding("utf8");
		let text = "";
		let handled = false;
		socket.on("data", (chunk: string) => {
			if (handled) {
				return;
			}
			text += chunk;
			if (!text.includes("\n") && Buffer.byteLength(text) <= MAX_RESTART_BYTES) {
				return;
			}
			handled = true;
			try {
				if (Buffer.byteLength(text) > MAX_RESTART_BYTES) {
					throw new Error("Restart request is too large");
				}
				const payload: unknown = JSON.parse(text.slice(0, text.indexOf("\n")));
				socket.end(`${JSON.stringify({ ok: true, message: queue(payload, { restartMessageSource: "shell" }) })}\n`);
			} catch (error) {
				socket.end(
					`${JSON.stringify({ ok: false, message: error instanceof Error ? error.message : String(error) })}\n`,
				);
			}
		});
	};
	const startControlServer = async (context: ExtensionContext): Promise<void> => {
		const runtime = takeManagedWorkerRuntime(host);
		directory = mkdtempSync(join(tmpdir(), "pi-restart-"));
		const shortTmp = getRestartSocketFallback(directory);
		if (shortTmp !== undefined) {
			rmSync(directory, { recursive: true, force: true });
			directory = mkdtempSync(join(shortTmp, "pi-restart-"));
		}
		if (runtime) {
			try {
				atomicWriteFileSync(join(directory, "runtime.json"), JSON.stringify(runtime), 0o600, { fsync: false });
			} catch {
				// This process pin is advisory and must not disable restart.
			}
		}
		socketPath = join(directory, "s");
		const control = createServer(attachControlSocket);
		server = control;
		await new Promise<void>((resolve, reject) => {
			control.once("error", reject);
			control.listen(socketPath, () => {
				control.off("error", reject);
				control.on("error", (error) => {
					if (server === control) {
						context.ui.notify(`Restart control error: ${error.message}`, "warning");
					}
				});
				control.unref();
				resolve();
			});
		});
		process.env[RESTART_SOCKET_ENV] = socketPath;
	};

	install = (pi) => {
		pi.on("session_start", async (_event, context) => {
			if (context.mode !== "tui") {
				return;
			}
			cancel();
			cleanup();
			ctx = context;
			api = pi;
			try {
				await startControlServer(context);
			} catch (error) {
				cleanup();
				if (handoff) {
					throw error;
				}
				const warn = () =>
					context.ui.notify(
						`Restart control is unavailable: ${error instanceof Error ? error.message : String(error)}`,
						"warning",
					);
				if (started) {
					warn();
				} else {
					startupWarning = warn;
				}
			}
			// A new session's footer starts without statuses, also when this process already ran stale code.
			if (ctx === context && session) {
				const current = session();
				const runtimeFiles =
					isNonEmptyString(managedInvocation) && isNonEmptyString(managedWorker)
						? [managedInvocation, managedWorker, ...getInstallChangePaths()]
						: [];
				staleWatch = watchStaleSources(
					current.getLoadedCodeSources(),
					runtimeFiles,
					(isCurrent) => checkStale(context, current, isCurrent),
					reportStaleError,
				);
			}
		});
		pi.on("agent_settled", () => {
			staleWatch?.settled();
		});
		pi.on("message_end", (event) => {
			if (event.message.role === "assistant" && event.message.stopReason === "aborted") {
				cancel("the agent run was interrupted.");
			}
		});
		pi.on("session_compact_failed", (event) => {
			if (event.aborted) {
				cancel("compaction was interrupted.");
			}
		});
		pi.on("before_agent_start", (event) => {
			if (!ctx) {
				return;
			}
			// A recorded prompt section: a copy of this session that runs without managed control,
			// such as a forked child session, starts from the same leading system message and gets
			// the section's removal as a later one.
			const { systemPromptOptions } = event;
			systemPromptOptions.sections.restart = guidance;
			if (systemPromptOptions.forceSystemPrompt !== undefined) {
				systemPromptOptions.forceSystemPrompt += `\n\n${guidance}`;
			}
		});
		// Before the guidance was a recorded section, every request carried it in the leading
		// system message without recording it. A window recorded then still has no `restart` in
		// that message; keep sending the same text there so its cached prefix and thinking blocks
		// stay valid. The window's next compaction records the section and ends this.
		pi.on(
			"context_with_system",
			(event) => {
				if (!ctx || event.messages.length === 0) {
					return;
				}
				const first = event.messages[0];
				if (first.role !== "system" || first.sections?.restart !== undefined) {
					return;
				}
				return {
					messages: [
						{ ...first, sections: { ...first.sections, restart: `<restart>\n${guidance}\n</restart>` } },
						...event.messages.slice(1),
					],
				};
			},
			{ readOnly: true },
		);
		pi.registerCommand("restart", {
			description: "Restart Pi on the same saved session; optional text continues afterward",
			handler: async (message, context) => {
				try {
					const origin = context.inputOrigin;
					const detail = queue(message.trim() !== "" ? { message } : {}, {
						...(origin?.kind === "human" ? { restartMessageSource: "user" } : {}),
						...(origin ? { restartMessageOrigin: origin } : {}),
					});
					context.reportCommandResult?.({ kind: "queued", detail });
					context.ui.notify(detail, "info");
				} catch (error) {
					context.reportCommandResult?.({
						kind: "rejected",
						detail: error instanceof RestartRefusal ? error.message : "Restart request refused.",
					});
					context.ui.notify(error instanceof Error ? error.message : String(error), "error");
				}
			},
		});
		pi.on("session_shutdown", (event) => {
			if (event.reason !== "quit") {
				cancel();
			}
			pending = undefined;
			cleanup();
		});
	};
	return {
		host,
		bindInput(check) {
			input = check;
		},
		bindSession(current) {
			session = current;
			// Start the initial disk read as soon as the loaded extension sources are known,
			// before watch debounce or retry can confuse a new edit with the failed candidate.
			if (suppressFailedTarget) {
				fallbackSources ??= current()
					.getStaleSources()
					.then(sourceDigests)
					.catch((error: unknown) => {
						reportStaleError(error);
						return null;
					});
			}
		},
		async ready() {
			if (handoff && !ctx) {
				throw new Error("Managed restart extension did not initialize");
			}
			if (handoff && ctx?.sessionManager.getSessionId() !== handoff.sessionId) {
				throw new Error("Restart session identity mismatch");
			}
			await send({ type: "pi:ready" });
			// The send callback only proves the bytes left; the launcher may already be timing out.
			// Without acceptance this worker is shutting down, so never start its continuation.
			if (!(await host.ready)) {
				await new Promise<never>(() => {
					/* Wait until launcher terminates this unaccepted worker. */
				});
			}
		},
		start() {
			if (started) {
				return;
			}
			started = true;
			startupWarning?.();
			startupWarning = undefined;
			if (isNonEmptyString(handoff?.failure)) {
				ctx?.ui.notify(handoff.failure, "warning");
			}
			if (!handoff || !isNonEmptyString(handoff.message)) {
				return;
			}
			emitRestartContinuation(api, handoff.message, handoff.failure, { restartMessageOrigin, restartMessageSource });
		},
		interrupt(reason = "the run was interrupted.") {
			cancel(reason);
		},
		beginShutdown(source) {
			if (shutdown && (!shutdown.restarting || source === "extension")) {
				return shutdown.restarting;
			}
			if (source !== "extension") {
				clearRequest();
				discardWorkingSession();
			}
			shutdown = { source, restarting: phase.kind === "committed" };
			settleReady(false);
			// A disconnected launcher cannot roll back, so the exit stands without the notice.
			if (phase.kind === "starting" && phase.inherited && source !== "signal") {
				exitNotice = send({ type: "pi:exit" }).catch(() => undefined);
			}
			return shutdown.restarting;
		},
		disposition() {
			if (shutdown?.restarting === true) {
				return "handoff";
			}
			if (phase.kind === "starting" && phase.inherited && shutdown?.source === "signal") {
				return "provisional";
			}
			return "release";
		},
		async completeShutdown() {
			if (shutdown?.restarting !== true) {
				await exitNotice;
				return;
			}
			try {
				if (phase.kind !== "committed") {
					throw new Error("Managed restart lost its committed request");
				}
				if (!isNonEmptyString(workingSession)) {
					throw new Error("Managed restart has no complete native working-session state");
				}
				await send({
					type: "pi:restart",
					request: phase.intent.request,
					session: { ...phase.session, workingSession },
				});
				artifactDirectory = undefined;
			} catch (error) {
				discardWorkingSession();
				throw error;
			}
		},
		async captureFinal(activeSession) {
			if (shutdown?.restarting !== true) {
				return false;
			}
			const hold = await activeSession.acquireWorkingSession({ requireIdle: true });
			try {
				// A real quit can supersede the handoff while a save hook is running.
				if (!isRestarting()) {
					return false;
				}
				// Detached jobs survive worker replacement. Sleep readiness belongs to whole-compute exit.
				artifactDirectory = realpathSync(mkdtempSync(join(tmpdir(), "pi-restart-state-")));
				const path = join(artifactDirectory, "working-session.json");
				// The launcher stays loaded across worker upgrades and only forwards known request fields.
				const intent = phase.kind === "committed" ? phase.intent : undefined;
				writeWorkingSession(path, {
					...hold.state,
					restartMessageSource: intent?.restartMessageSource,
					restartMessageOrigin: intent?.restartMessageOrigin,
				});
				hold.assertHeld();
				workingSession = path;
			} catch (error) {
				discardWorkingSession();
				throw error;
			} finally {
				await hold.release();
			}
			return isRestarting();
		},
	};
}
