import { type Context, withTelemetry } from "@earendil-works/chord/context";
import { copyJson } from "@earendil-works/chord/json";
import { isMessageOrigin } from "@earendil-works/pi-ai/utils/message-origin";
import {
	createTypedSpanStarter,
	NOOP_TELEMETRY_CONTEXT,
	type TelemetryContext,
	type TelemetrySpan,
} from "@earendil-works/pi-telemetry";
import { UserEntry } from "../entries.ts";
import { ConversationBusy, ConversationIdle, ReadAfterWrite } from "../errors.ts";
import { entryMediaRefs, externalizeContent, externalizeEntry, mediaRefsInContent } from "../media/content.ts";
import type { ObservedCommit, SessionImpl } from "../session/session.ts";
import type { Transaction } from "../session/transaction.ts";
import { isSettled } from "../signals.ts";
import type { ConversationId, EntryDraft, JsonObject, SubmissionId, SubmissionRecord, Tx } from "../types.ts";
import { checkMaxTurns, placedHead } from "./agent.ts";
import { startRun } from "./generation.ts";
import {
	appendInput,
	applyBoundary,
	hasQueuedReset,
	type InboxContent,
	InboxDoc,
	isDisplayOnly,
	isStale,
	pickInputEntry,
	prepareBoundary,
	type QueueModes,
	removeInboxItem,
} from "./inbox.ts";
import { LiveDoc } from "./live.ts";
import { DURABLE_TELEMETRY_SCHEMA } from "./telemetry.ts";
import type {
	Extension,
	InputEntry,
	SettledSubmissionRecord,
	Submission,
	SubmissionAdmission,
	SubmissionAdmissionDocuments,
	SubmissionDraft,
	UserInput,
} from "./types.ts";
import { closedError, freezeJson, Waiters } from "./util.ts";

type AbortResult = "aborted" | "already_placed" | "settled";
type Admission = { readonly id: SubmissionId; readonly status: "queued" | "placed" | "done" };

const DIRECT_INPUT_ENTRY = { kind: UserEntry.kind, origin: { kind: "human" } } satisfies InputEntry;

/** Admission, waits, and withdrawal of the durable submissions of one Harness. */
export class Submissions {
	readonly #telemetry: TelemetryContext;
	readonly #session: SessionImpl;
	readonly #now: () => number;
	/** Read at each admission, on the Session line. */
	readonly #queueModes: () => QueueModes;
	/** Enable task scheduling; submitting or waiting asks for progress. */
	readonly #resume: () => void;
	readonly #extensions: () => readonly Pick<Extension, "onSubmissionAdmitted">[];
	readonly #waiters = new Waiters<SubmissionId, SettledSubmissionRecord>();
	#closed = false;

	constructor(
		session: SessionImpl,
		now: () => number,
		queueModes: () => QueueModes,
		resume: () => void,
		extensions: () => readonly Pick<Extension, "onSubmissionAdmitted">[],
		telemetry: TelemetryContext = NOOP_TELEMETRY_CONTEXT,
	) {
		this.#telemetry = telemetry;
		this.#session = session;
		this.#now = now;
		this.#queueModes = queueModes;
		this.#resume = resume;
		this.#extensions = extensions;
		session.followCommits((publication) => this.#observe(publication));
		session.subscribeClose(() => {
			this.#closed = true;
			this.#waiters.rejectAll(closedError(this.#session));
		});
	}

	/** Admit a submission in one commit; see `admitSubmission()`. */
	async submit(conversationId: ConversationId, draft: SubmissionDraft, context: Context): Promise<Submission> {
		const { id } = await this.#traced(conversationId, draft, context, (span) =>
			this.#session.commitWith(
				(tx) => this.#admit(tx, conversationId, draft, span, false),
				withTelemetry(span, context),
				undefined,
				{ admission: true },
			),
		);
		return new SubmissionHandle(id, this);
	}

	/**
	 * Admit a submission inside the caller's commit `tx`, with the rules of `submit()`. The admission is stored or lost
	 * with that commit. It must come before the commit's first table write, another admission's included.
	 */
	async admit(tx: Tx, conversationId: ConversationId, draft: SubmissionDraft): Promise<SubmissionId> {
		if (!this.#session.ownsTransaction(tx)) throw new Error("The transaction belongs to another Session");
		// Enforced on every path: admission reads tables only on some (request IDs, an idle boundary, a steer's trace).
		if (tx.hasTableWrite) throw new ReadAfterWrite("submit(tx, draft)");
		const admission = await this.#traced(conversationId, draft, tx.context, (span) =>
			this.#admit(tx, conversationId, draft, span, true),
		);
		return admission.id;
	}

	#admit(
		tx: Transaction,
		conversationId: ConversationId,
		draft: SubmissionDraft,
		span: TelemetrySpan,
		entryAdmission: boolean,
	): Promise<Admission> {
		const extensions = draft.type === "write" ? [] : this.#extensions();
		const project = extensions.some((extension) => extension.onSubmissionAdmitted !== undefined)
			? (admission: SubmissionAdmission) =>
					tx.requireSubmissionProjection(projectAdmission(tx, admission, extensions))
			: undefined;
		return admitSubmission(tx, conversationId, draft, this.#now(), this.#queueModes(), span, entryAdmission, project);
	}

	/** Run one admission in its `pi.durable.submit` span, asking for progress first, as the run it starts needs it. */
	#traced(
		conversationId: ConversationId,
		draft: SubmissionDraft,
		context: Context,
		admit: (span: TelemetrySpan) => Promise<Admission>,
	): Promise<Admission> {
		this.#resume();
		// Inputs and continues start runs: root traces linked to their callers.
		const startsRun = draft.type !== "write";
		const parent = startsRun ? this.#telemetry : context.telemetry;
		return createTypedSpanStarter(parent, [DURABLE_TELEMETRY_SCHEMA])(
			"pi.durable.submit",
			{
				"submission.type": draft.type,
				"conversation.id": conversationId,
			},
			async (span) => {
				if (startsRun) span.addLink({ context: context.telemetry });
				try {
					const admission = await admit(span);
					span.setAttributes({ "submission.id": admission.id, result: admission.status });
					return admission;
				} catch (error) {
					// Error text may contain caller content. Record only the status.
					span.setStatus({ status: "error" });
					throw error;
				}
			},
		);
	}

	/** Handle for an existing submission, or `undefined`. */
	async get(id: SubmissionId, context: Context): Promise<Submission | undefined> {
		const record = await this.#session.readOnLine((storage) => storage.submission(id, context));
		return record === undefined ? undefined : new SubmissionHandle(record.id, this);
	}

	async status(id: SubmissionId, context: Context): Promise<SubmissionRecord> {
		const record = await this.#session.readOnLine((storage) => storage.submission(id, context));
		if (record === undefined) throw new Error(`Submission ${id} does not exist`);
		return record;
	}

	async wait(id: SubmissionId, context: Context): Promise<SettledSubmissionRecord> {
		this.#resume();
		// Check and register on the line so no settling publication falls between them.
		const found = await this.#session.readOnLine(async (storage) => {
			const record = await storage.submission(id, context);
			if (record === undefined) throw new Error(`Submission ${id} does not exist`);
			if (isSettled(record)) return { promise: Promise.resolve(record) };
			// Close rejects registered waiters synchronously and may begin during the read.
			if (this.#closed) throw closedError(this.#session);
			return { promise: this.#waiters.add(id, context) };
		});
		return found.promise;
	}

	/** Withdraw a queued submission and remove its inbox item; placed inputs and settled submissions are reported. */
	abort(id: SubmissionId, context: Context, conversationId?: ConversationId): Promise<AbortResult | "not_found"> {
		return this.#session.commitWith(async (tx) => {
			const record = await tx.submission(id);
			if (record === undefined || (conversationId !== undefined && record.conversationId !== conversationId)) {
				return "not_found";
			}
			if (record.status === "queued") {
				if (!(await removeInboxItem(tx, record.conversationId, id))) return "already_placed";
				tx.settleSubmission(id, { status: "unanswered", reason: "aborted" });
				return "aborted";
			}
			return record.status === "placed" ? "already_placed" : "settled";
		}, context);
	}

	#observe(publication: ObservedCommit): void {
		// A commit held in memory changes documents only.
		if (publication.kind === "memory") return;
		for (const change of publication.changes) {
			if (change.type !== "submission" || !isSettled(change.value)) continue;
			this.#waiters.resolve(change.value.id, change.value);
		}
	}
}

class SubmissionHandle implements Submission {
	readonly id: SubmissionId;
	readonly #submissions: Submissions;

	constructor(id: SubmissionId, submissions: Submissions) {
		this.id = id;
		this.#submissions = submissions;
	}

	status(context: Context): Promise<SubmissionRecord> {
		return this.#submissions.status(this.id, context);
	}

	wait(context: Context): Promise<SettledSubmissionRecord> {
		return this.#submissions.wait(this.id, context);
	}

	async abort(context: Context): Promise<AbortResult> {
		const result = await this.#submissions.abort(this.id, context);
		if (result === "not_found") throw new Error(`Submission ${this.id} does not exist`);
		return result;
	}
}

/**
 * Reject an input entry an untyped caller got wrong: its kind must be a non-empty string. `pi.` kinds are pi core's by
 * convention (spec section 12, "Reserved `pi.` names"), not checked.
 */
function checkInputEntry(entry: InputEntry): void {
	const { kind, origin } = entry;
	if (typeof kind !== "string" || kind.length === 0) {
		throw new TypeError(`An input entry's kind must be a non-empty string, got ${String(kind)}`);
	}
	if (origin !== undefined && !isMessageOrigin(origin)) throw new TypeError("Invalid input entry origin");
}

async function projectAdmission(
	tx: Tx,
	admission: SubmissionAdmission,
	extensions: readonly Pick<Extension, "onSubmissionAdmitted">[],
): Promise<void> {
	const documents: SubmissionAdmissionDocuments = {
		doc: (token) => tx.doc(token, admission.conversationId),
	};
	Object.freeze(documents);
	for (const extension of extensions) {
		if (extension.onSubmissionAdmitted !== undefined) await extension.onSubmissionAdmitted(admission, documents);
	}
}

/**
 * Admit a submission inside a commit (spec §6); both `Conversation.submit()` forms and conversation-owned compactions
 * share it. A known request ID returns its existing submission without writing. A display-only write (only `kind` and
 * `data`) is appended and settled `done` at once, busy or not, as it changes nothing the model sees; only behind a
 * queued reset it queues, so it lands after the reset instead of before it in the context the reset ends. A busy
 * conversation queues anything else in `pi.inbox`, or rejects `whenBusy: "reject"` input and any continue with
 * `ConversationBusy`; an idle one rejects `whenIdle: "reject"` input with `ConversationIdle`. An idle continue places
 * queued items and starts a run with them and itself, placing no entry of its own. An idle conversation with queued
 * items queues it behind them and runs a final boundary. Otherwise idle input places its entry (`pi.user`, or the
 * input's own) and starts a run, and an idle write appends its entry and settles `done`, or `stale` when its head
 * reaches before the active range. `entryAdmission` is disabled when the enclosing commit already runs batch admission
 * (`Submissions.submit()`) or for post-effect writes that must commit with their usage.
 */
export async function admitSubmission(
	tx: Tx,
	conversationId: ConversationId,
	draft: SubmissionDraft,
	now: number,
	queueModes: QueueModes,
	span?: TelemetrySpan,
	entryAdmission = true,
	project?: (admission: SubmissionAdmission) => Promise<void>,
): Promise<Admission> {
	if (draft.type === "input" && draft.entry !== undefined) checkInputEntry(draft.entry);
	if (draft.type === "input" && draft.maxTurns !== undefined) checkMaxTurns(draft.maxTurns);
	if (draft.requestId !== undefined) {
		const existing = await tx.submissionByRequest(conversationId, draft.requestId);
		if (existing !== undefined) {
			if (existing.type !== draft.type) {
				throw new Error(`Request ${draft.requestId} already identifies a submission of type ${existing.type}`);
			}
			return { id: existing.id, status: existing.status === "unanswered" ? "done" : existing.status };
		}
	}
	if (project === undefined || draft.type === "write") {
		return stageSubmission(tx, conversationId, draft, now, queueModes, span, entryAdmission);
	}
	// Give the projection the same immutable sender snapshot that the inbox or placed entry uses.
	const entry =
		draft.type === "input" && draft.entry !== undefined ? freezeJson(pickInputEntry(draft.entry)) : undefined;
	const admitted = await stageSubmission(
		tx,
		conversationId,
		draft.type === "input" && entry !== undefined ? { ...draft, entry } : draft,
		now,
		queueModes,
		span,
		entryAdmission,
	);
	const fields = {
		id: admitted.id,
		conversationId,
		...(draft.requestId === undefined ? {} : { requestId: draft.requestId }),
	};
	await project(
		Object.freeze(draft.type === "input" ? { ...fields, type: "input", entry } : { ...fields, type: "continue" }),
	);
	return admitted;
}

/** Stage a fresh admission after validation and deduplication. */
async function stageSubmission(
	tx: Tx,
	conversationId: ConversationId,
	draft: SubmissionDraft,
	now: number,
	queueModes: QueueModes,
	span: TelemetrySpan | undefined,
	entryAdmission: boolean,
): Promise<Admission> {
	const fields = {
		conversationId,
		requestId: draft.requestId,
		trace: span?.propagation?.inject(span),
		notify: draft.notify,
	};
	if (
		draft.type === "write" &&
		isDisplayOnly(draft.entry) &&
		!hasQueuedReset((await tx.doc(InboxDoc, conversationId)).items)
	) {
		const entry = await tx.appendEntry(conversationId, draft.entry, { admission: entryAdmission });
		const write = { ...fields, type: "write", status: "done", entry: entry.id } as const;
		return { id: (await tx.createSubmission(write)).id, status: "done" };
	}
	const live = await tx.doc(LiveDoc, conversationId);
	const busy = live.run !== undefined;
	const whenBusy = draft.type === "input" ? (draft.whenBusy ?? "steer") : undefined;
	if (whenBusy === "steer" && live.run !== undefined && span?.propagation !== undefined) {
		const run = await tx.task(live.run.taskId);
		if (run?.trace !== undefined) span.addLink({ context: span.propagation.extract(run.trace) });
	}
	if (busy && whenBusy === "reject") throw new ConversationBusy(conversationId);
	if (!busy && draft.type === "input" && draft.whenIdle === "reject") throw new ConversationIdle(conversationId);
	if (draft.type === "continue") {
		// Never queued: whether a run can continue depends on how the current one ends. Rejected before any write.
		if (busy) throw new ConversationBusy(conversationId);
		const boundary = await prepareBoundary(tx, conversationId, queueModes);
		const { id } = await tx.createSubmission({ ...fields, type: "continue", status: "placed" });
		// Items an earlier failed run left queued (`afterFailedRun: "keep"`) are placed first and join the run. Its history
		// starts with the failed run's, so `afterRun` hooks see what that run did.
		const { users, first, maxTurns } = await applyBoundary(tx, boundary, "final", now);
		await startRun(tx, conversationId, live, {
			inputs: [...users, id],
			first: live.runFailure?.first ?? first,
			freshAt: users.length > 0 ? now : undefined,
			maxTurns,
		});
		return { id, status: "placed" };
	}
	// A boundary reads the table, so it is prepared before the first table write; a busy one needs none.
	const boundary = busy ? undefined : await prepareBoundary(tx, conversationId, queueModes);
	if (boundary === undefined || boundary.inbox.items.length > 0) {
		const { id } = await tx.createSubmission({
			...fields,
			type: draft.type,
			status: "queued",
		});
		// Hosts may leave optional fields `undefined`; drafts take strict JSON.
		let stored: EntryDraft | UserInput;
		if (draft.type === "write") {
			stored = await externalizeEntry(draft.entry, tx.media);
			tx.claimMedia(entryMediaRefs(stored), `inbox:${id}`);
		} else if (typeof draft.content === "string") stored = draft.content;
		else {
			stored = await externalizeContent(draft.content, tx.media);
			tx.claimMedia(mediaRefsInContent(stored), `inbox:${id}`);
		}
		const value = copyJson(stored, {
			omitUndefinedProperties: true,
		});
		const items = (boundary?.inbox ?? (await tx.doc(InboxDoc, conversationId))).items;
		if (draft.type === "write") items.push({ id, mode: "write", entry: value as JsonObject });
		else {
			const mode = whenBusy === "steer" ? "steer" : "followUp";
			const content = value as InboxContent;
			items.push({
				id,
				mode,
				content,
				entry: pickInputEntry(draft.entry ?? DIRECT_INPUT_ENTRY),
				...(draft.maxTurns === undefined ? {} : { maxTurns: draft.maxTurns }),
				...(draft.onAbort === "keep" ? { onAbort: "keep" as const } : {}),
			});
		}
		if (boundary === undefined) return { id, status: "queued" };
		const { users, first, maxTurns } = await applyBoundary(tx, boundary, "final", now, id);
		if (users.length > 0) await startRun(tx, conversationId, live, { inputs: users, first, maxTurns, freshAt: now });
		return { id, status: draft.type === "write" ? "done" : users.at(-1) === id ? "placed" : "queued" };
	}
	if (draft.type === "write") {
		if (isStale(boundary, draft.entry)) {
			const stale = { status: "unanswered", reason: "stale" } as const;
			return {
				id: (await tx.createSubmission({ ...fields, type: "write", ...stale })).id,
				status: "done",
			};
		}
		const entry = await tx.appendEntry(conversationId, draft.entry, { admission: entryAdmission });
		if (draft.entry.head !== undefined) await placedHead(tx, conversationId, entry);
		const write = { ...fields, type: "write", status: "done", entry: entry.id } as const;
		return { id: (await tx.createSubmission(write)).id, status: "done" };
	}
	const entry = await appendInput(
		tx,
		conversationId,
		draft.content,
		draft.entry ?? DIRECT_INPUT_ENTRY,
		now,
		entryAdmission,
	);
	const input = { ...fields, type: "input", status: "placed", entry: entry.id } as const;
	const { id } = await tx.createSubmission(input);
	await startRun(tx, conversationId, live, { inputs: [id], first: entry.id, maxTurns: draft.maxTurns, freshAt: now });
	return { id, status: "placed" };
}
