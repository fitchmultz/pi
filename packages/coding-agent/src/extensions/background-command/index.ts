import { existsSync, lstatSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { Box, type Component, Text, truncateToWidth } from "@earendil-works/pi-tui/primitives";
import lockfile from "proper-lockfile";
import type {
	AgentBeforeSettleEvent,
	CustomMessageEntryDraft,
	ExtensionContext,
	ExtensionFactory,
	MessageRenderer,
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
	readBackgroundCommand,
	releaseEphemeralBackgroundCommandDirectory,
	summarizeBackgroundCommand,
} from "./jobs.ts";
import { backgroundCommandOutputTail } from "./output-tail.ts";
import {
	BACKGROUND_COMMAND_NOTICE,
	BACKGROUND_COMMAND_RECEIPT,
	BACKGROUND_COMMAND_RUN_STATE,
	BackgroundCommandReceipts,
	LOG_RETENTION_MS,
} from "./receipts.ts";
import { createBackgroundCommandTool } from "./tool.ts";
import { BackgroundCommandWatch } from "./watch.ts";

export { BACKGROUND_COMMAND_NOTICE } from "./receipts.ts";

/** First line of every notice. The card's summary row says the same, so the preview leaves it out. */
const NOTICE_HEADING = "Background commands finished:\n";
/** Rows of a notice before it is expanded: the row count of collapsed bash output. */
const NOTICE_PREVIEW_LINES = 5;

interface BackgroundCommandNoticeDetails {
	jobIds: string[];
	/** Absent from notices recorded before compact rows. */
	jobs?: Pick<BackgroundCommandJob, "id" | "status" | "finishedAt">[];
}

interface DeliveryLease {
	readonly release: () => void;
	readonly controller: AbortController;
	recovery?: Promise<void>;
	clearRecovery: () => void;
}

interface LogExpiry {
	expires: number;
	finishedVerified: boolean;
}

class Monitor {
	readonly root: string;
	readonly watch: BackgroundCommandWatch;
	readonly receipts: BackgroundCommandReceipts;
	readonly acknowledged = new Set<string>();
	readonly idlePending = new Set<string>();
	readonly logExpiry = new Map<string, LogExpiry>();
	context: ExtensionContext;
	lease?: DeliveryLease;
	queued?: NodeJS.Immediate;
	inspecting = false;
	reschedule = false;
	status?: string;
	nextPruneAt = Number.POSITIVE_INFINITY;

	constructor(root: string, context: ExtensionContext, receipts: BackgroundCommandReceipts, onChange: () => void) {
		this.root = root;
		this.context = context;
		this.receipts = receipts;
		this.watch = new BackgroundCommandWatch(root, onChange);
	}

	releaseLease(): void {
		const active = this.lease;
		this.lease = undefined;
		active?.controller.abort();
		active?.release();
	}

	pruneExpiredLogs(now: number): void {
		if (now < this.nextPruneAt) {
			return;
		}
		this.nextPruneAt = Number.POSITIVE_INFINITY;
		for (const [id, entry] of this.logExpiry) {
			if (entry.expires > now) {
				this.nextPruneAt = Math.min(this.nextPruneAt, entry.expires);
				continue;
			}
			this.logExpiry.delete(id);
			let finishedVerified = entry.finishedVerified;
			if (!finishedVerified) {
				const finishedExpires = readFinishedLogExpiry(this.root, id);
				if (finishedExpires === undefined) {
					continue;
				}
				finishedVerified = true;
				if (finishedExpires > now) {
					this.scheduleLogExpiry(id, finishedExpires, true);
					continue;
				}
			}
			const retryAt = pruneSingleLog(this.root, id, now);
			if (retryAt !== undefined) {
				this.scheduleLogExpiry(id, retryAt, finishedVerified);
			}
		}
	}

	scheduleLogExpiry(id: string, expires: number, finishedVerified: boolean): void {
		this.logExpiry.set(id, { expires, finishedVerified });
		this.nextPruneAt = Math.min(this.nextPruneAt, expires);
	}

	recordLogExpiry(job: BackgroundCommandJob): void {
		this.acknowledged.add(job.id);
		const expires = Date.parse(job.finishedAt ?? "") + LOG_RETENTION_MS;
		if (Number.isFinite(expires)) {
			this.scheduleLogExpiry(job.id, expires, true);
		}
	}

	skipAcknowledgedJob(id: string, now: number): boolean {
		if (this.acknowledged.has(id)) {
			return true;
		}
		if (!this.receipts.terminal.has(id) || this.receipts.pending.has(id)) {
			return false;
		}
		this.acknowledged.add(id);
		const finishedExpires = this.receipts.terminal.get(id);
		if (finishedExpires !== undefined && finishedExpires > now) {
			this.scheduleLogExpiry(id, finishedExpires, false);
			return true;
		}
		// Already acknowledged with a final non-unknown status in the session journal.
		// Only read job/state metadata if output.log still exists and is old enough to prune.
		const log = join(this.root, id, "output.log");
		try {
			const info = lstatSync(log, { throwIfNoEntry: false });
			if (info?.isFile() === true) {
				this.scheduleLogExpiry(id, info.mtimeMs + LOG_RETENTION_MS, false);
			}
		} catch {
			// Best effort: an inaccessible log must not trigger historical reads or stop delivery.
		}
		return true;
	}

	clearIdlePending(receipts: BackgroundCommandReceipts): boolean {
		let cleared = false;
		for (const id of this.idlePending) {
			this.idlePending.delete(id);
			if (!receipts.seen.has(id)) {
				receipts.pending.delete(id);
				cleared = true;
			}
		}
		return cleared;
	}

	beginInspect(): boolean {
		if (this.inspecting) {
			this.reschedule = true;
			return false;
		}
		this.inspecting = true;
		return true;
	}
	pruneSeenIdlePending(): void {
		for (const id of this.idlePending) {
			if (this.receipts.seen.has(id)) {
				this.idlePending.delete(id);
			}
		}
	}
}

function readFinishedLogExpiry(root: string, id: string): number | undefined {
	try {
		const job = readBackgroundCommand(root, id);
		if (!backgroundCommandFinished(job) || job.status === "unknown") {
			return undefined;
		}
		const expires = Date.parse(job.finishedAt ?? "") + LOG_RETENTION_MS;
		return Number.isFinite(expires) ? expires : undefined;
	} catch {
		return undefined;
	}
}

function pruneSingleLog(root: string, id: string, now: number): number | undefined {
	// Unlink only the fixed log pathname in a job directory, never a path from job metadata.
	const directory = join(root, id);
	const log = join(directory, "output.log");
	try {
		if (lstatSync(directory, { throwIfNoEntry: false })?.isDirectory() !== true) {
			return undefined;
		}
		const info = lstatSync(log, { throwIfNoEntry: false });
		if (info?.isFile() !== true) {
			return undefined;
		}
		const logExpires = info.mtimeMs + LOG_RETENTION_MS;
		if (logExpires <= now) {
			unlinkSync(log);
			return undefined;
		}
		return logExpires;
	} catch {
		// Best effort: an unwritable log must not stop delivery. Retry on the next bind.
		return undefined;
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getErrnoCode(error: unknown): string | undefined {
	return isRecord(error) && typeof error.code === "string" ? error.code : undefined;
}

function formatNoticeJob(job: BackgroundCommandJob): string {
	const { id, status, exitCode, commandPreview, logFile, error } = summarizeBackgroundCommand(job);
	const summary = JSON.stringify({ id, status, exitCode, commandPreview, logFile, error });
	if (status === "succeeded") {
		return summary;
	}
	const tail = backgroundCommandOutputTail(job, { maxLines: 20, maxBytes: 2048 });
	return tail !== "" ? `${summary}\nOutput tail:\n${tail}` : summary;
}

function countUnsuccessfulJobs(
	jobs: Pick<BackgroundCommandJob, "id" | "status">[] | undefined,
): Map<BackgroundCommandJob["status"], number> {
	const unsuccessful = new Map<BackgroundCommandJob["status"], number>();
	for (const { status } of jobs ?? []) {
		if (status !== "succeeded") {
			unsuccessful.set(status, (unsuccessful.get(status) ?? 0) + 1);
		}
	}
	return unsuccessful;
}

function formatNoticeSummary(
	details: BackgroundCommandNoticeDetails | undefined,
	theme: Parameters<MessageRenderer<BackgroundCommandNoticeDetails>>[2],
): string {
	const jobs = details?.jobs;
	const count = jobs?.length ?? details?.jobIds.length ?? 0;
	const noun = count === 1 ? "command" : "commands";
	const unsuccessful = countUnsuccessfulJobs(jobs);
	return [
		theme.fg("muted", `${count} background ${noun} finished`),
		...[...unsuccessful].map(([status, n]) =>
			theme.fg(
				status === "failed" || status === "timed_out" ? "error" : "warning",
				`${n} ${status.replace("_", " ")}`,
			),
		),
	].join(theme.fg("muted", ", "));
}

function renderNoticeCard(
	message: Parameters<MessageRenderer<BackgroundCommandNoticeDetails>>[0],
	renderOptions: Parameters<MessageRenderer<BackgroundCommandNoticeDetails>>[1],
	theme: Parameters<MessageRenderer<BackgroundCommandNoticeDetails>>[2],
): Component {
	const summary = formatNoticeSummary(message.details, theme);
	if (renderOptions.compactView === true) {
		const line = " ".repeat(renderOptions.outputPad) + summary;
		return { render: (width: number) => [truncateToWidth(line, width)], invalidate: () => undefined };
	}
	const text =
		typeof message.content === "string"
			? message.content
			: message.content
					.filter((part) => part.type === "text")
					.map((part) => part.text)
					.join("\n");
	const body = text.startsWith(NOTICE_HEADING) ? text.slice(NOTICE_HEADING.length) : text;
	const card = new Box(renderOptions.outputPad, 1, (line) => theme.bg("customMessageBg", line));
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
			formatHint: (hidden) =>
				formatExpandMoreHint(theme, `${hidden} earlier lines`, (keybinding, description) =>
					renderOptions.keyHint(keybinding, description),
				),
		}),
	);
	return card;
}

function notifyMonitorStopped(ctx: ExtensionContext, root: string, error: unknown): void {
	try {
		ctx.ui.notify(`Background command monitoring stopped: ${String(error)}. Job files remain in ${root}.`, "error");
	} catch {
		// Context already disposed.
	}
}

export interface BackgroundCommandExtensionOptions {
	/**
	 * The host keeps a run open until `AgentSession.getBackgroundWork()` is empty, so a print or JSON
	 * run does not end before a job's completion. The tool then omits its one-shot guidance.
	 */
	hostWaits?: boolean;
	/**
	 * Set to `"exclusive"` only when this extension is the sole job starter for the session.
	 * Resume still discovers jobs left by the previous owner. Shared sessions watch for new jobs from other owners.
	 */
	sessionOwnership?: "shared" | "exclusive";
}

export function createBackgroundCommandExtension(options: BackgroundCommandExtensionOptions = {}): ExtensionFactory {
	const exclusive = options.sessionOwnership === "exclusive";
	const factory: ExtensionFactory = (pi) => {
		let monitor: Monitor | undefined;
		// After an abort, only the jobs started since that abort can wake the session.
		let wakeAllowed: Set<string> | undefined;
		let saving = false;
		const isSaving = (): boolean => saving;

		function stop(): void {
			const current = monitor;
			monitor = undefined;
			if (!current) {
				return;
			}
			clearImmediate(current.queued);
			current.watch.close();
			current.releaseLease();
			if (current.status !== undefined && current.status !== "") {
				try {
					current.context.ui.setStatus("background-command", undefined);
				} catch {
					// SDK disposal can invalidate the context without a session_shutdown event.
				}
			}
		}
		function schedule(current = monitor): void {
			if (!current) {
				return;
			}
			if (current.inspecting) {
				current.reschedule = true;
				return;
			}
			if (current.queued) {
				return;
			}
			current.queued = setImmediate(() => {
				current.queued = undefined;
				inspect(current).catch((error: unknown) => {
					notifyMonitorStopped(current.context, current.root, error);
				});
			}).unref();
		}
		function resume(ctx: ExtensionContext): Monitor | undefined {
			const root = findBackgroundCommandDirectory(ctx.sessionManager);
			if (root !== undefined) {
				return start(ctx, root);
			}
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
			const current = new Monitor(root, ctx, receipts, () => schedule(current));
			monitor = current;
			wakeAllowed = receipts.wakeAllowedOnBind;
			schedule(current);
			return current;
		}
		function clearUnpersistedPending(receipts: BackgroundCommandReceipts, ctx: ExtensionContext): void {
			const journal = ctx.sessionManager.getSessionFile();
			// A waking model turn will materialize its journal; an idle session may never do so.
			if (
				receipts.pending.size === 0 ||
				(journal !== undefined && journal !== "" && (!ctx.isIdle() || existsSync(journal)))
			) {
				return;
			}
			for (const id of receipts.pending) {
				if (receipts.seen.has(id)) {
					receipts.pending.delete(id);
				}
			}
		}
		function reconcile(current: Monitor, ctx: ExtensionContext): BackgroundCommandJob[] {
			const { root, receipts, watch } = current;
			receipts.update(ctx.sessionManager);
			clearUnpersistedPending(receipts, ctx);
			const paths = exclusive ? undefined : watch.watchStorage();
			const now = Date.now();
			const jobs = listBackgroundCommands(root, (id) => current.skipAcknowledgedJob(id, now));
			const remaining = jobs.filter((job) => {
				// Unknown outcomes can resolve later; only acknowledged final records are immutable.
				if (
					!receipts.seen.has(job.id) ||
					receipts.pending.has(job.id) ||
					!backgroundCommandFinished(job) ||
					job.status === "unknown"
				) {
					return true;
				}
				current.recordLogExpiry(job);
				return false;
			});
			current.pruneExpiredLogs(now);
			const running = remaining.filter((job) => !backgroundCommandFinished(job)).length;
			const outstanding =
				running > 0 || receipts.pending.size > 0 || remaining.some((job) => !receipts.seen.has(job.id));
			if (paths !== undefined || remaining.length > 0 || outstanding) {
				watch.watchJobs(paths ?? watch.watchStorage(), remaining, outstanding);
			} else {
				watch.close();
			}
			const status = running > 0 ? `BG: ${running}` : undefined;
			if (status !== current.status) {
				ctx.ui.setStatus("background-command", status);
				current.status = status;
			}
			if (!outstanding) {
				current.releaseLease();
			}
			return remaining;
		}
		function acquireLease(current: Monitor, ctx: ExtensionContext): DeliveryLease | undefined {
			if (current.lease) {
				return current.lease;
			}
			const controller = new AbortController();
			try {
				const release = lockfile.lockSync(current.root, {
					realpath: false,
					onCompromised: () => {
						current.lease = undefined;
						controller.abort();
						if (monitor === current) {
							stop();
						}
					},
				});
				const journal = ctx.sessionManager.getSessionFile();
				const recovery =
					journal !== undefined && journal !== ""
						? current.receipts.recover(journal, controller.signal)
						: undefined;
				const lease: DeliveryLease = {
					release,
					controller,
					recovery,
					clearRecovery() {
						this.recovery = undefined;
					},
				};
				current.lease = lease;
				return lease;
			} catch (error) {
				const code = getErrnoCode(error);
				if (code === "ELOCKED" || code === "EEXIST" || (code === "ENOENT" && existsSync(current.root))) {
					return;
				}
				throw error;
			}
		}
		async function finishRecovery(current: Monitor, lease: DeliveryLease, recovery: Promise<void>): Promise<boolean> {
			try {
				await recovery;
			} catch (error) {
				if (lease.controller.signal.aborted) {
					return false;
				}
				stop();
				throw error;
			}
			if (lease.recovery === recovery) {
				lease.clearRecovery();
			}
			return current.lease === lease;
		}
		function isDeliveryBlocked(ctx: ExtensionContext, requireIdle: boolean): boolean {
			return isSaving() || ctx.hasPendingMessages() || (requireIdle && !ctx.isIdle());
		}
		function pickAndMarkCompleted(
			activeJobs: BackgroundCommandJob[],
			seen: ReadonlySet<string>,
			pending: Set<string>,
		): (CustomMessageEntryDraft & { details: BackgroundCommandNoticeDetails }) | undefined {
			const completed = activeJobs
				.filter((job) => backgroundCommandFinished(job) && !seen.has(job.id) && !pending.has(job.id))
				.slice(0, 20);
			if (completed.length === 0) {
				return;
			}
			for (const job of completed) {
				pending.add(job.id);
			}
			return {
				type: "custom_message",
				customType: BACKGROUND_COMMAND_NOTICE,
				origin: { kind: "job", name: "background_command" },
				display: true,
				details: {
					jobIds: completed.map((job) => job.id),
					jobs: completed.map(({ id, status, finishedAt }) => ({
						id,
						status,
						...(finishedAt === undefined ? {} : { finishedAt }),
					})),
				},
				content: `${NOTICE_HEADING}${completed.map(formatNoticeJob).join("\n\n")}`,
			};
		}
		function canUseLease(
			current: Monitor,
			lease: DeliveryLease,
			ctx: ExtensionContext,
			requireIdle: boolean,
		): boolean {
			return monitor === current && current.lease === lease && !isDeliveryBlocked(ctx, requireIdle);
		}
		async function completion(
			current: Monitor,
			ctx: ExtensionContext,
			jobs: BackgroundCommandJob[],
			requireIdle = false,
		): Promise<(CustomMessageEntryDraft & { details: BackgroundCommandNoticeDetails }) | undefined> {
			const { seen, pending } = current.receipts;
			if (
				isDeliveryBlocked(ctx, requireIdle) ||
				!jobs.some((job) => !seen.has(job.id) || !backgroundCommandFinished(job))
			) {
				return;
			}
			const lease = acquireLease(current, ctx);
			if (!lease) {
				return;
			}
			let activeJobs = jobs;
			if (lease.recovery) {
				if (
					!(await finishRecovery(current, lease, lease.recovery)) ||
					!canUseLease(current, lease, ctx, requireIdle)
				) {
					return;
				}
				activeJobs = reconcile(current, ctx);
			}
			return canUseLease(current, lease, ctx, requireIdle)
				? pickAndMarkCompleted(activeJobs, seen, pending)
				: undefined;
		}
		function getPendingJournalRecovery(current: Monitor, ctx: ExtensionContext): Promise<void> | undefined {
			const { lease, receipts } = current;
			const journal = ctx.sessionManager.getSessionFile();
			// An accepted in-memory notice can still await persistence. Keep the lease until
			// the receipt is visible to another process reading the journal.
			if (
				!lease ||
				journal === undefined ||
				journal === "" ||
				![...receipts.pending].some((id) => receipts.seen.has(id))
			) {
				return undefined;
			}
			lease.recovery ??= receipts.recover(journal, lease.controller.signal);
			return lease.recovery;
		}
		async function deliverIdleNotice(
			current: Monitor,
			ctx: ExtensionContext,
			jobs: BackgroundCommandJob[],
		): Promise<void> {
			const notice = await completion(current, ctx, jobs, true);
			if (!notice || monitor !== current) {
				return;
			}
			const { jobIds } = notice.details;
			for (const id of jobIds) {
				current.idlePending.add(id);
			}
			const triggerTurn = shouldWake(jobIds, ctx);
			pi.sendMessage(notice, { deliverAs: "steer", triggerTurn });
			// A notice that doesn't wake the model appends directly, without a turn boundary.
			if (!triggerTurn) {
				current.receipts.update(ctx.sessionManager);
				if (jobIds.every((id) => current.receipts.seen.has(id))) {
					schedule(current);
				}
			}
		}
		function finishInspect(current: Monitor): void {
			current.inspecting = false;
			if (current.reschedule && monitor === current) {
				current.reschedule = false;
				schedule(current);
			}
		}
		async function handleRecoveredJobs(
			current: Monitor,
			ctx: ExtensionContext,
			jobs: BackgroundCommandJob[],
		): Promise<void> {
			if (!ctx.isIdle()) {
				if (!isSaving() && hasWakingCompletion(current, ctx, jobs)) {
					pi.events.emit(WAKE_SLEEP_EVENT, {
						sessionId: ctx.sessionManager.getSessionId(),
						reason: "background command finished",
					});
				}
				return;
			}
			let readyJobs = jobs;
			if (
				current.idlePending.size > 0 &&
				!isDeliveryBlocked(ctx, false) &&
				current.clearIdlePending(current.receipts)
			) {
				readyJobs = reconcile(current, ctx);
			}
			await deliverIdleNotice(current, ctx, readyJobs);
		}
		async function runInspectCycle(current: Monitor, ctx: ExtensionContext): Promise<void> {
			if (findBackgroundCommandDirectory(ctx.sessionManager) !== current.root) {
				stop();
				return;
			}
			let jobs = reconcile(current, ctx);
			current.pruneSeenIdlePending();
			const recovery = getPendingJournalRecovery(current, ctx);
			if (recovery !== undefined) {
				const lease = current.lease;
				if (lease === undefined || !(await finishRecovery(current, lease, recovery)) || monitor !== current) {
					return;
				}
				jobs = reconcile(current, ctx);
			}
			await handleRecoveredJobs(current, ctx, jobs);
		}
		async function inspect(current: Monitor): Promise<void> {
			if (monitor !== current || !current.beginInspect()) {
				return;
			}
			const ctx = current.context;
			try {
				await runInspectCycle(current, ctx);
			} catch (error) {
				if (monitor === current) {
					stop();
				}
				notifyMonitorStopped(ctx, current.root, error);
			} finally {
				finishInspect(current);
			}
		}
		function shouldWake(jobIds: string[], ctx: ExtensionContext): boolean {
			const allowed = wakeAllowed;
			return Boolean(ctx.model) && (!allowed || jobIds.some((id) => allowed.has(id)));
		}
		function hasWakingCompletion(current: Monitor, ctx: ExtensionContext, jobs: BackgroundCommandJob[]): boolean {
			const { seen, pending } = current.receipts;
			const jobIds = jobs
				.filter((job) => backgroundCommandFinished(job) && !seen.has(job.id) && !pending.has(job.id))
				.map((job) => job.id);
			if (jobIds.length === 0 || !shouldWake(jobIds, ctx)) {
				return false;
			}
			if (!current.lease) {
				try {
					if (lockfile.checkSync(current.root, { realpath: false })) {
						return false;
					}
				} catch {
					return false;
				}
			}
			return true;
		}
		function suppressWake(): void {
			if (wakeAllowed?.size === 0) {
				return;
			}
			pi.appendEntry(BACKGROUND_COMMAND_RUN_STATE, true);
			wakeAllowed = new Set();
		}
		function clearWakeSuppression(): void {
			if (!wakeAllowed) {
				return;
			}
			pi.appendEntry(BACKGROUND_COMMAND_RUN_STATE, false);
			wakeAllowed = undefined;
		}
		function allowJobWake(id: string): void {
			if (!wakeAllowed) {
				return;
			}
			pi.appendEntry(BACKGROUND_COMMAND_RUN_STATE, id);
			wakeAllowed.add(id);
		}
		function recordCodemodeReceipts(current: Monitor, event: TurnEndEvent | AgentBeforeSettleEvent): void {
			if (event.type !== "turn_end") {
				return;
			}
			const ids = current.receipts.codemodeReceipts(event.toolResults);
			if (ids.length > 0) {
				pi.appendEntry(BACKGROUND_COMMAND_RECEIPT, ids);
			}
		}
		function shouldDeferBoundary(event: TurnEndEvent | AgentBeforeSettleEvent, ctx: ExtensionContext): boolean {
			if (event.outcome === "aborted" || ctx.signal?.aborted === true) {
				suppressWake();
				return true;
			}
			// Error turns always exit the low-level loop and ignore turn_end continuation;
			// defer completion delivery until retries finish or agent_before_settle can wake the run.
			return event.type === "turn_end" && event.outcome === "error";
		}
		async function boundary(event: TurnEndEvent | AgentBeforeSettleEvent, ctx: ExtensionContext) {
			if (shouldDeferBoundary(event, ctx)) {
				return;
			}
			const current = resume(ctx);
			if (!current) {
				return;
			}
			recordCodemodeReceipts(current, event);
			const notice = await completion(current, ctx, reconcile(current, ctx));
			if (ctx.signal?.aborted === true) {
				suppressWake();
			}
			if (!notice) {
				return;
			}
			return {
				entries: [...event.entries, notice],
				continue: event.continue || shouldWake(notice.details.jobIds, ctx),
			};
		}

		pi.registerTool(
			createBackgroundCommandTool(
				pi,
				(ctx) => {
					const current = start(ctx, backgroundCommandDirectory(ctx.sessionManager));
					// Publication is synchronous after this callback. Reconcile even if the worker fails to start.
					if (exclusive) {
						schedule(current);
					}
					return current.root;
				},
				{ hostWaits: options.hostWaits ?? false, onJobStarted: allowJobWake },
			),
		);
		pi.registerMessageRenderer<BackgroundCommandNoticeDetails>(
			BACKGROUND_COMMAND_NOTICE,
			(message, renderOptions, theme) => {
				// Expanded, Pi draws its default card: the label and the whole notice.
				if (renderOptions.expanded) {
					return;
				}
				return renderNoticeCard(message, renderOptions, theme);
			},
		);
		pi.events.on(CHECK_SLEEP_WAKE_EVENT, (data: unknown) => {
			if (!monitor || isSaving() || !isRecord(data) || (typeof data.reason === "string" && data.reason !== "")) {
				return;
			}
			const ctx = monitor.context;
			const sessionId = typeof data.sessionId === "string" ? data.sessionId : undefined;
			if (sessionId !== undefined && sessionId !== "" && sessionId !== ctx.sessionManager.getSessionId()) {
				return;
			}
			if (hasWakingCompletion(monitor, ctx, reconcile(monitor, ctx)) && !Object.isFrozen(data)) {
				try {
					data.reason = "background command finished";
				} catch {
					// A non-writable payload still gets the probe result without mutating it.
				}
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
			if (event.source !== "extension") {
				clearWakeSuppression();
			}
		});
		pi.on("turn_end", boundary);
		pi.on("agent_before_settle", boundary);
		pi.on("message_end", ({ message }) => {
			if (message.role === "user") {
				clearWakeSuppression();
			}
			// Pi emits message_end before persistence. Read the committed entries on the next loop turn.
			if (
				(message.role === "toolResult" && message.toolName === "background_command") ||
				(message.role === "custom" && message.customType === BACKGROUND_COMMAND_NOTICE)
			) {
				schedule();
			}
		});
		pi.on("turn_start", () => {
			// A boundary draft may just have committed a notice without a message_end event.
			if ((monitor?.receipts.pending.size ?? 0) > 0) {
				schedule();
			}
		});
		pi.on("agent_settled", (event, ctx) => {
			if (!monitor) {
				return;
			}
			// An abort after turn_end (including during retry backoff) can skip agent_before_settle.
			if (event.aborted) {
				suppressWake();
			}
			monitor.receipts.update(ctx.sessionManager);
			for (const id of monitor.receipts.pending) {
				if (!monitor.receipts.seen.has(id)) {
					monitor.receipts.pending.delete(id);
				}
			}
			monitor.idlePending.clear();
			schedule();
		});
		pi.on("background_work", (_event, ctx) => {
			// A stopped monitor sends no notice. When another process holds the shared lease,
			// its copy of the session receives the notices instead.
			if (!monitor) {
				return;
			}
			const { root: directory, lease, receipts } = monitor;
			const owner = ctx.sessionManager;
			if (findBackgroundCommandDirectory(owner) !== directory) {
				return;
			}
			receipts.update(ctx.sessionManager);
			const jobs = listBackgroundCommands(directory, (id) => receipts.seen.has(id));
			if (jobs.length === 0) {
				return;
			}
			schedule();
			if (!lease && lockfile.checkSync(directory, { realpath: false })) {
				return;
			}
			return {
				work: jobs.map((job) => ({
					id: job.id,
					description: summarizeBackgroundCommand(job).commandPreview.replace(/\s+/g, " "),
					survivesRestart: true,
					cancel: async () => {
						if (findBackgroundCommandDirectory(owner) !== directory) {
							throw new Error(NO_BACKGROUND_JOB);
						}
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
			let excludeId: ((id: string) => boolean) | undefined;
			if (sessionRoot !== undefined) {
				if (monitor?.root === sessionRoot) {
					monitor.receipts.update(ctx.sessionManager);
					const { acknowledged, receipts } = monitor;
					excludeId = (id) => acknowledged.has(id) || receipts.terminal.has(id);
				} else {
					const { terminal } = new BackgroundCommandReceipts(ctx.sessionManager);
					excludeId = (id) => terminal.has(id);
				}
			}
			const jobs = sessionRoot !== undefined ? listBackgroundCommands(sessionRoot, excludeId) : [];
			return {
				blockers: jobs
					.filter((job) => !backgroundCommandFinished(job))
					.map((job) => `Background command ${job.id} is ${job.status}`),
			};
		});
		pi.on("session_shutdown", (event, ctx) => {
			stop();
			if (event.reason !== "reload") {
				releaseEphemeralBackgroundCommandDirectory(ctx.sessionManager);
			}
		});
	};
	factory.supportsLiveSteering = true;
	return factory;
}

export default createBackgroundCommandExtension();
