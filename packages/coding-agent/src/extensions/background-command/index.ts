import { existsSync, lstatSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { Box, Text, truncateToWidth } from "@earendil-works/pi-tui/primitives";
import lockfile from "proper-lockfile";
import type {
	AgentBeforeSettleEvent,
	CustomMessageEntryDraft,
	ExtensionContext,
	ExtensionFactory,
	TurnEndEvent,
} from "../../core/extensions/types.ts";
import { formatExpandMoreHint } from "../../core/tools/render-utils.ts";
import { VisualLinePreview } from "../../core/tools/visual-line-preview.ts";
import { CHECK_SLEEP_WAKE_EVENT, WAKE_SLEEP_EVENT } from "../persistent/index.ts";
import {
	type BackgroundCommandJob,
	backgroundCommandDirectory,
	backgroundCommandFinished,
	cancelBackgroundCommand,
	findBackgroundCommandDirectory,
	listBackgroundCommands,
	NO_BACKGROUND_JOB,
	summarizeBackgroundCommand,
} from "./jobs.ts";
import { backgroundCommandOutputTail } from "./output-tail.ts";
import {
	BACKGROUND_COMMAND_NOTICE,
	BACKGROUND_COMMAND_RECEIPT,
	BACKGROUND_COMMAND_RUN_STATE,
	BackgroundCommandReceipts,
} from "./receipts.ts";
import { createBackgroundCommandTool } from "./tool.ts";
import { BackgroundCommandWatch } from "./watch.ts";

export { BACKGROUND_COMMAND_NOTICE } from "./receipts.ts";

const LOG_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;
/** First line of every notice. The card's summary row says the same, so the preview leaves it out. */
const NOTICE_HEADING = "Background commands finished:\n";
/** Rows of a notice before it is expanded: the row count of collapsed bash output. */
const NOTICE_PREVIEW_LINES = 5;

interface BackgroundCommandNoticeDetails {
	jobIds: string[];
	/** Absent from notices recorded before compact rows. */
	jobs?: Pick<BackgroundCommandJob, "id" | "status">[];
}

interface DeliveryLease {
	release: () => void;
	controller: AbortController;
	recovery?: Promise<void>;
}

interface Monitor {
	root: string;
	context: ExtensionContext;
	watch: BackgroundCommandWatch;
	receipts: BackgroundCommandReceipts;
	lease?: DeliveryLease;
	queued?: NodeJS.Immediate;
	inspecting: boolean;
	reschedule: boolean;
	status?: string;
	acknowledged: Set<string>;
	idlePending: Set<string>;
	logExpiry: Map<string, number>;
	nextPruneAt: number;
}

function pruneExpiredLogs(monitor: Monitor, now: number): void {
	if (now < monitor.nextPruneAt) return;
	monitor.nextPruneAt = Number.POSITIVE_INFINITY;
	for (const [id, expires] of monitor.logExpiry) {
		if (expires > now) {
			monitor.nextPruneAt = Math.min(monitor.nextPruneAt, expires);
			continue;
		}
		monitor.logExpiry.delete(id);
		// Unlink only the fixed log pathname in a job directory, never a path from job metadata.
		const directory = join(monitor.root, id);
		const log = join(directory, "output.log");
		try {
			if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) continue;
			const info = lstatSync(log, { throwIfNoEntry: false });
			if (!info?.isFile()) continue;
			const logExpires = info.mtimeMs + LOG_RETENTION_MS;
			if (logExpires <= now) unlinkSync(log);
			else {
				monitor.logExpiry.set(id, logExpires);
				monitor.nextPruneAt = Math.min(monitor.nextPruneAt, logExpires);
			}
		} catch {
			// Best effort: an unwritable log must not stop delivery. Retry on the next bind.
		}
	}
}

export interface BackgroundCommandExtensionOptions {
	/**
	 * The host keeps a run open until `AgentSession.getBackgroundWork()` is empty, so a print or JSON
	 * run does not end before a job's completion. The tool then omits its one-shot guidance.
	 */
	hostWaits?: boolean;
}

export function createBackgroundCommandExtension(options: BackgroundCommandExtensionOptions = {}): ExtensionFactory {
	const factory: ExtensionFactory = (pi) => {
		let monitor: Monitor | undefined;
		// After an abort, only the jobs started since that abort can wake the session.
		let wakeAllowed: Set<string> | undefined;
		let saving = false;

		function releaseLease(current: Monitor): void {
			const lease = current.lease;
			current.lease = undefined;
			lease?.controller.abort();
			lease?.release();
		}
		function stop(): void {
			const current = monitor;
			monitor = undefined;
			if (!current) return;
			clearImmediate(current.queued);
			current.watch.close();
			releaseLease(current);
			if (current.status) {
				try {
					current.context.ui.setStatus("background-command", undefined);
				} catch {
					// SDK disposal can invalidate the context without a session_shutdown event.
				}
			}
		}
		function schedule(current = monitor): void {
			if (!current) return;
			if (current.inspecting) {
				current.reschedule = true;
				return;
			}
			if (current.queued) return;
			current.queued = setImmediate(() => {
				current.queued = undefined;
				void inspect(current);
			}).unref();
		}
		function resume(ctx: ExtensionContext): Monitor | undefined {
			const root = findBackgroundCommandDirectory(ctx.sessionManager);
			if (root) return start(ctx, root);
			stop();
			return;
		}
		function start(ctx: ExtensionContext, root: string): Monitor {
			if (monitor?.root === root) {
				monitor.context = ctx;
				return monitor;
			}
			stop();
			const receipts = new BackgroundCommandReceipts(ctx.sessionManager);
			const current: Monitor = {
				root,
				context: ctx,
				receipts,
				watch: new BackgroundCommandWatch(root, () => schedule(current)),
				inspecting: false,
				reschedule: false,
				acknowledged: new Set(),
				idlePending: new Set(),
				logExpiry: new Map(),
				nextPruneAt: Number.POSITIVE_INFINITY,
			};
			monitor = current;
			wakeAllowed = receipts.wakeAllowedOnBind;
			schedule(current);
			return current;
		}
		function reconcile(current: Monitor, ctx: ExtensionContext): BackgroundCommandJob[] {
			const { root, receipts, watch } = current;
			receipts.update(ctx.sessionManager);
			const journal = ctx.sessionManager.getSessionFile();
			// A waking model turn will materialize its journal; an idle session may never do so.
			if (receipts.pending.size && (!journal || (ctx.isIdle() && !existsSync(journal)))) {
				for (const id of receipts.pending) if (receipts.seen.has(id)) receipts.pending.delete(id);
			}
			const paths = watch.watchStorage();
			const jobs = listBackgroundCommands(root, current.acknowledged);
			const remaining = jobs.filter((job) => {
				// Unknown outcomes can resolve later; only acknowledged final records are immutable.
				if (
					!receipts.seen.has(job.id) ||
					receipts.pending.has(job.id) ||
					!backgroundCommandFinished(job) ||
					job.status === "unknown"
				)
					return true;
				current.acknowledged.add(job.id);
				const expires = Date.parse(job.finishedAt ?? "") + LOG_RETENTION_MS;
				if (Number.isFinite(expires)) {
					current.logExpiry.set(job.id, expires);
					current.nextPruneAt = Math.min(current.nextPruneAt, expires);
				}
				return false;
			});
			pruneExpiredLogs(current, Date.now());
			const running = remaining.filter((job) => !backgroundCommandFinished(job)).length;
			const outstanding =
				running > 0 || receipts.pending.size > 0 || remaining.some((job) => !receipts.seen.has(job.id));
			watch.watchJobs(paths, remaining, outstanding);
			const status = running ? `BG: ${running}` : undefined;
			if (status !== current.status) {
				ctx.ui.setStatus("background-command", status);
				current.status = status;
			}
			if (!outstanding) releaseLease(current);
			return remaining;
		}
		function acquireLease(current: Monitor, ctx: ExtensionContext): DeliveryLease | undefined {
			if (current.lease) return current.lease;
			const controller = new AbortController();
			try {
				const release = lockfile.lockSync(current.root, {
					realpath: false,
					onCompromised: () => {
						current.lease = undefined;
						controller.abort();
						if (monitor === current) stop();
					},
				});
				const journal = ctx.sessionManager.getSessionFile();
				const recovery = journal ? current.receipts.recover(journal, controller.signal) : undefined;
				current.lease = { release, controller, recovery };
				return current.lease;
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				if (code === "ELOCKED" || code === "EEXIST" || (code === "ENOENT" && existsSync(current.root))) return;
				throw error;
			}
		}
		async function finishRecovery(current: Monitor, lease: DeliveryLease, recovery: Promise<void>): Promise<boolean> {
			try {
				await recovery;
			} catch (error) {
				if (lease.controller.signal.aborted) return false;
				stop();
				throw error;
			}
			if (lease.recovery === recovery) lease.recovery = undefined;
			return current.lease === lease;
		}
		async function completion(
			current: Monitor,
			ctx: ExtensionContext,
			jobs: BackgroundCommandJob[],
			requireIdle = false,
		): Promise<(CustomMessageEntryDraft & { details: BackgroundCommandNoticeDetails }) | undefined> {
			const { seen, pending } = current.receipts;
			if (
				saving ||
				ctx.hasPendingMessages() ||
				(requireIdle && !ctx.isIdle()) ||
				!jobs.some((job) => !seen.has(job.id) || !backgroundCommandFinished(job))
			)
				return;
			const lease = acquireLease(current, ctx);
			if (!lease) return;
			const recovery = lease.recovery;
			if (recovery) {
				if (
					!(await finishRecovery(current, lease, recovery)) ||
					saving ||
					ctx.hasPendingMessages() ||
					(requireIdle && !ctx.isIdle())
				)
					return;
				jobs = reconcile(current, ctx);
			}
			if (current.lease !== lease || saving || ctx.hasPendingMessages() || (requireIdle && !ctx.isIdle())) return;
			const completed = jobs
				.filter((job) => backgroundCommandFinished(job) && !seen.has(job.id) && !pending.has(job.id))
				.slice(0, 20);
			if (!completed.length) return;
			for (const job of completed) pending.add(job.id);
			return {
				type: "custom_message",
				customType: BACKGROUND_COMMAND_NOTICE,
				display: true,
				details: {
					jobIds: completed.map((job) => job.id),
					jobs: completed.map(({ id, status }) => ({ id, status })),
				},
				content: `${NOTICE_HEADING}${completed
					.map((job) => {
						const { id, status, exitCode, commandPreview, logFile, error } = summarizeBackgroundCommand(job);
						const summary = JSON.stringify({ id, status, exitCode, commandPreview, logFile, error });
						if (status === "succeeded") return summary;
						const tail = backgroundCommandOutputTail(job, { maxLines: 20, maxBytes: 2048 });
						return tail ? `${summary}\nOutput tail:\n${tail}` : summary;
					})
					.join("\n\n")}`,
			};
		}
		async function inspect(current: Monitor): Promise<void> {
			if (monitor !== current) return;
			if (current.inspecting) {
				current.reschedule = true;
				return;
			}
			current.inspecting = true;
			const ctx = current.context;
			try {
				if (findBackgroundCommandDirectory(ctx.sessionManager) !== current.root) {
					stop();
					return;
				}
				let jobs = reconcile(current, ctx);
				const { lease, receipts } = current;
				for (const id of current.idlePending) {
					if (receipts.seen.has(id)) current.idlePending.delete(id);
				}
				const journal = ctx.sessionManager.getSessionFile();
				// An accepted in-memory notice can still await persistence. Keep the lease until
				// the receipt is visible to another process reading the journal.
				if (lease && journal && [...receipts.pending].some((id) => receipts.seen.has(id))) {
					lease.recovery ??= receipts.recover(journal, lease.controller.signal);
					if (!(await finishRecovery(current, lease, lease.recovery))) return;
					jobs = reconcile(current, ctx);
				}
				if (!ctx.isIdle()) {
					if (!saving && hasWakingCompletion(current, ctx, jobs)) {
						pi.events.emit(WAKE_SLEEP_EVENT, {
							sessionId: ctx.sessionManager.getSessionId(),
							reason: "background command finished",
						});
					}
					return;
				}
				if (current.idlePending.size > 0 && !saving && !ctx.hasPendingMessages()) {
					let cleared = false;
					for (const id of current.idlePending) {
						current.idlePending.delete(id);
						if (!receipts.seen.has(id)) {
							receipts.pending.delete(id);
							cleared = true;
						}
					}
					if (cleared) jobs = reconcile(current, ctx);
				}
				const notice = await completion(current, ctx, jobs, true);
				if (notice && monitor === current) {
					const { jobIds } = notice.details;
					for (const id of jobIds) current.idlePending.add(id);
					const triggerTurn = shouldWake(jobIds, ctx);
					pi.sendMessage(notice, { deliverAs: "steer", triggerTurn });
					// A notice that doesn't wake the model appends directly, without a turn boundary.
					if (!triggerTurn) {
						receipts.update(ctx.sessionManager);
						if (jobIds.every((id) => receipts.seen.has(id))) schedule(current);
					}
				}
			} catch (error) {
				if (monitor === current) stop();
				try {
					ctx.ui.notify(
						`Background command monitoring stopped: ${String(error)}. Job files remain in ${current.root}.`,
						"error",
					);
				} catch {
					/* Context already disposed. */
				}
			} finally {
				current.inspecting = false;
				if (current.reschedule && monitor === current) {
					current.reschedule = false;
					schedule(current);
				}
			}
		}
		function shouldWake(jobIds: string[], ctx: ExtensionContext): boolean {
			const allowed = wakeAllowed;
			return !!ctx.model && (!allowed || jobIds.some((id) => allowed.has(id)));
		}
		function hasWakingCompletion(current: Monitor, ctx: ExtensionContext, jobs: BackgroundCommandJob[]): boolean {
			const { seen, pending } = current.receipts;
			const jobIds = jobs
				.filter((job) => backgroundCommandFinished(job) && !seen.has(job.id) && !pending.has(job.id))
				.map((job) => job.id);
			if (!jobIds.length || !shouldWake(jobIds, ctx)) return false;
			if (!current.lease) {
				try {
					if (lockfile.checkSync(current.root, { realpath: false })) return false;
				} catch {
					return false;
				}
			}
			return true;
		}
		function suppressWake(): void {
			if (wakeAllowed?.size === 0) return;
			pi.appendEntry(BACKGROUND_COMMAND_RUN_STATE, true);
			wakeAllowed = new Set();
		}
		function clearWakeSuppression(): void {
			if (!wakeAllowed) return;
			pi.appendEntry(BACKGROUND_COMMAND_RUN_STATE, false);
			wakeAllowed = undefined;
		}
		function allowJobWake(id: string): void {
			if (!wakeAllowed) return;
			pi.appendEntry(BACKGROUND_COMMAND_RUN_STATE, id);
			wakeAllowed.add(id);
		}
		async function boundary(event: TurnEndEvent | AgentBeforeSettleEvent, ctx: ExtensionContext) {
			const signal = ctx.signal;
			if (event.outcome === "aborted" || signal?.aborted) {
				suppressWake();
				return;
			}
			// Error turns always exit the low-level loop and ignore turn_end continuation;
			// defer completion delivery until retries finish or agent_before_settle can wake the run.
			if (event.type === "turn_end" && event.outcome === "error") return;
			const current = resume(ctx);
			if (!current) return;
			if (event.type === "turn_end") {
				const ids = current.receipts.codemodeReceipts(event.toolResults);
				if (ids.length) pi.appendEntry(BACKGROUND_COMMAND_RECEIPT, ids);
			}
			const notice = await completion(current, ctx, reconcile(current, ctx));
			if (signal?.aborted) suppressWake();
			if (notice)
				return {
					entries: [...event.entries, notice],
					continue: event.continue || shouldWake(notice.details.jobIds, ctx),
				};
		}
		pi.registerTool(
			createBackgroundCommandTool(pi, (ctx) => start(ctx, backgroundCommandDirectory(ctx.sessionManager)).root, {
				...options,
				onJobStarted: allowJobWake,
			}),
		);
		pi.registerMessageRenderer<BackgroundCommandNoticeDetails>(
			BACKGROUND_COMMAND_NOTICE,
			(message, options, theme) => {
				// Expanded, Pi draws its default card: the label and the whole notice.
				if (options.expanded) return;
				const jobs = message.details?.jobs;
				const count = jobs?.length ?? message.details?.jobIds.length ?? 0;
				const unsuccessful = new Map<BackgroundCommandJob["status"], number>();
				for (const { status } of jobs ?? []) {
					if (status !== "succeeded") unsuccessful.set(status, (unsuccessful.get(status) ?? 0) + 1);
				}
				const summary = [
					theme.fg("muted", `${count} background ${count === 1 ? "command" : "commands"} finished`),
					...[...unsuccessful].map(([status, n]) =>
						theme.fg(
							status === "failed" || status === "timed_out" ? "error" : "warning",
							`${n} ${status.replace("_", " ")}`,
						),
					),
				].join(theme.fg("muted", ", "));
				if (options.compactView) {
					const line = " ".repeat(options.outputPad) + summary;
					return { render: (width: number) => [truncateToWidth(line, width)], invalidate() {} };
				}
				const text =
					typeof message.content === "string"
						? message.content
						: message.content
								.filter((part) => part.type === "text")
								.map((part) => part.text)
								.join("\n");
				const body = text.startsWith(NOTICE_HEADING) ? text.slice(NOTICE_HEADING.length) : text;
				const card = new Box(options.outputPad, 1, (line) => theme.bg("customMessageBg", line));
				card.addChild(new Text(summary, 0, 0));
				// A failed job's output is last in the notice and ends with its error, so the preview keeps
				// the end, like collapsed bash output.
				card.addChild(
					new VisualLinePreview({
						text: body
							.trimEnd()
							.split("\n")
							.map((line) => theme.fg("customMessageText", line))
							.join("\n"),
						maxVisualLines: NOTICE_PREVIEW_LINES,
						keep: "end",
						formatHint: (hidden) => formatExpandMoreHint(theme, `${hidden} earlier lines`, options.keyHint),
					}),
				);
				return card;
			},
		);
		pi.events.on(CHECK_SLEEP_WAKE_EVENT, (data) => {
			const probe = data as { sessionId?: string; reason?: string } | undefined;
			if (!probe || probe.reason || !monitor || saving) return;
			const ctx = monitor.context;
			if (probe.sessionId && probe.sessionId !== ctx.sessionManager.getSessionId()) return;
			const jobs = reconcile(monitor, ctx);
			if (hasWakingCompletion(monitor, ctx, jobs)) {
				probe.reason = "background command finished";
			}
		});
		pi.on("session_start", (_event, ctx) => {
			stop();
			wakeAllowed = undefined;
			resume(ctx);
		});
		pi.on("before_agent_start", (event, ctx) => {
			resume(ctx);
			if (event.messageType !== "custom" || event.message.customType !== BACKGROUND_COMMAND_NOTICE) {
				clearWakeSuppression();
			}
		});
		pi.on("input", (event) => {
			if (event.source !== "extension") clearWakeSuppression();
		});
		pi.on("turn_end", boundary);
		pi.on("agent_before_settle", boundary);
		pi.on("message_end", ({ message }) => {
			if (message.role === "user") clearWakeSuppression();
			// Pi emits message_end before persistence. Read the committed entries on the next loop turn.
			if (
				(message.role === "toolResult" && message.toolName === "background_command") ||
				(message.role === "custom" && message.customType === BACKGROUND_COMMAND_NOTICE)
			)
				schedule();
		});
		pi.on("turn_start", () => {
			// A boundary draft may just have committed a notice without a message_end event.
			if (monitor?.receipts.pending.size) schedule();
		});
		pi.on("agent_settled", (event, ctx) => {
			if (!monitor) return;
			// An abort after turn_end (including during retry backoff) can skip agent_before_settle.
			if (event.aborted) suppressWake();
			monitor.receipts.update(ctx.sessionManager);
			for (const id of monitor.receipts.pending) {
				if (!monitor.receipts.seen.has(id)) monitor.receipts.pending.delete(id);
			}
			monitor.idlePending.clear();
			schedule();
		});
		pi.on("background_work", (_event, ctx) => {
			// A stopped monitor sends no notice. When another process holds the shared lease,
			// its copy of the session receives the notices instead.
			if (!monitor) return;
			const { root: directory, lease, receipts } = monitor;
			const owner = ctx.sessionManager;
			if (findBackgroundCommandDirectory(owner) !== directory) return;
			receipts.update(ctx.sessionManager);
			const jobs = listBackgroundCommands(directory, receipts.seen);
			if (!jobs.length) return;
			schedule();
			if (!lease && lockfile.checkSync(directory, { realpath: false })) return;
			return {
				work: jobs.map((job) => ({
					id: job.id,
					description: summarizeBackgroundCommand(job).commandPreview.replace(/\s+/g, " "),
					survivesRestart: true,
					cancel: async () => {
						if (findBackgroundCommandDirectory(owner) !== directory) throw new Error(NO_BACKGROUND_JOB);
						await cancelBackgroundCommand(directory, job.id);
					},
				})),
			};
		});
		pi.on("working_session_save", (event, ctx) => {
			saving = true;
			event.signal.addEventListener(
				"abort",
				() => {
					saving = false;
					schedule();
				},
				{ once: true },
			);
			// Detached jobs still block sleep after completion monitoring stops.
			const sessionRoot = findBackgroundCommandDirectory(ctx.sessionManager);
			const jobs = sessionRoot ? listBackgroundCommands(sessionRoot) : [];
			return {
				blockers: jobs
					.filter((job) => !backgroundCommandFinished(job))
					.map((job) => `Background command ${job.id} is ${job.status}`),
			};
		});
		pi.on("session_shutdown", stop);
	};
	factory.supportsLiveSteering = true;
	return factory;
}

export default createBackgroundCommandExtension();
