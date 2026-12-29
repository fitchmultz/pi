// `AgentConversation` served on a session's worker (target §9): one conversation, admitted by its agent thing.
// One local object per conversation follows Durable's view once, however many people read it (every holder reads),
// across the harnesses the worker opens (a reload of the harness plugin replaces the harness and the view continues),
// and maps it once to media references. A send's author is the call's caller. A queued send is taken back only by
// its sender, never by a Stop holder: a Stop withdraws every person's typed message at once, each kept for its sender
// (`returned`, `take`), this one message alone is its sender's. A compaction asked by hand is `hand-compaction.ts`'s,
// a running one's cancel `compaction-cancel.ts`'s. A send to the people (chat mode) and the chat the agent hears with
// the next input are `chat.ts`'s.

import type { Cursor, EntryId, InboxItem, InboxState, SubmissionId } from "@earendil-works/pi-durable";
import {
	type Context,
	epochNow,
	type FacetHost,
	forbidden,
	invalid,
	type JsonValue,
	type PiRoamPrincipal,
	unknown,
	until,
	whileFollowed,
} from "@earendil-works/pi-roam/v1";
import {
	ConversationKey,
	conversationId,
	conversationKey,
	type InputAuthor,
	inputAuthor,
	type PlacedMention,
} from "@earendil-works/pi-roam/v1/harness";
import { MENTIONS_MAX, type MentionPart } from "@earendil-works/pi-roam/v1/mentions";
import {
	type AgentState,
	admitBySessionAccess,
	type CompactionPolicy,
	type Conversation,
	type ConversationView,
	type LiveState,
} from "@earendil-works/pi-roam/v1/worker";
import {
	HarnessSettings,
	type OpenHarness,
	resolvedCompactionPolicy,
	SessionHarness,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { Expansion } from "@earendil-works/pi-roam/v1/worker/mentions";
import { chatDigest, chatMentions, markHeard, writeChat } from "./chat.ts";
import { cancelCompaction } from "./compaction-cancel.ts";
import {
	AgentConversation,
	type CompactionPolicySnapshot,
	type EntriesQuery,
	type MediaRef,
	mentionsOwnAgent,
	SAID_MAX,
	type SendPart,
	sameCompactionPolicy,
} from "./contract.ts";
import { compactByHand } from "./hand-compaction.ts";
import { entryContent, mediaBytes, mediaInfo, mediaPart, shownEntry, viewMapper } from "./media-references.ts";
import { messages } from "./messages.ts";
import { sessionsPlugin } from "./plugin.ts";
import { observeReturns, type ReturnRow, ReturnsDoc, stopConversation } from "./stop.ts";

/** One of a person's rows of `ReturnsDoc` as `AgentConversation.returned` gives it: without the person. */
type Returned = Omit<ReturnRow, "person">;

/**
 * One conversation's view, followed once for every reader of it: `raw` as Durable gives it (`null` for a key that is
 * no conversation of the session), `view` with media as references, and `returns`, its `ReturnsDoc` while followed
 * (`null` for a key that is no conversation).
 */
export const Followed = sessionsPlugin.local("followed-conversation", {
	version: 1,
	params: { conversation: ConversationKey },
	members: { raw: unknown(), view: unknown(), returns: whileFollowed(unknown()) },
});

/** Serves `AgentConversation` on `host`, and the one follow per conversation behind it. */
export function serveAgentConversation(host: FacetHost<PiRoamPrincipal>): void {
	// No linger: a follower left after its last reader would keep the worker from its idle stop.
	host.serve(Followed, ({ conversation }, self) => {
		const harness = self.registry(SessionHarness);
		const runSettings = self.registry(HarnessSettings);
		// A failed first attachment wakes again with the next harness given (Chord's follow over a registry value).
		self.retryOn(harness);
		const id = conversationId(conversation);
		const raw = self.follow(harness, async (open: OpenHarness, observer, ctx) => {
			if ((await open.durable.conversation(id, ctx)) === undefined) return { value: null, detach: () => {} };
			return open.durable.observeConversation(id, observer, ctx);
		});
		const mapped = viewMapper();
		let lastPolicy: CompactionPolicySnapshot | undefined;
		// Cast: `raw` is Durable's view, `unknown` on this local contract.
		// Durable's readonly records are JSON on this contract (Chord expects mutable JSON containers).
		const view = self.derive([raw, runSettings], ([value, run]) => {
			if (value === null) return null;
			const rawView = value as ConversationView;
			const mappedView = mapped(rawView);
			const live = rawView.docs["pi.live"] as Readonly<LiveState> | undefined;
			const agent = rawView.docs["pi.agent"] as Readonly<AgentState> | undefined;
			const resolved = toPolicySnapshot(resolvedCompactionPolicy(run, agent ?? {}, live?.run?.policy));
			let kept = lastPolicy;
			if (kept === undefined || !sameCompactionPolicy(kept, resolved)) {
				lastPolicy = resolved;
				kept = resolved;
			}
			return {
				...mappedView,
				docs: { ...mappedView.docs, "pi.policy": kept },
			} as unknown as JsonValue;
		});
		const returns = self.follow(harness, async (open: OpenHarness, observer, ctx) => {
			if ((await open.durable.conversation(id, ctx)) === undefined) return { value: null, detach: () => {} };
			return observeReturns(open, id, observer, ctx);
		});
		return { raw, view, returns };
	});
	host.serve(
		AgentConversation,
		({ session, conversation }, principal, _admitted, self) => {
			const harness = self.registry(SessionHarness);
			const id = conversationId(conversation);
			// The harness may still be opening when a call comes (a worker just started): the call waits for it as long as
			// its caller's context lets it, and for the conversation, which a key of no conversation of the session
			// refuses.
			const open = async (ctx: Context): Promise<{ harness: OpenHarness; conversation: Conversation }> => {
				const value = await until(harness, (found) => found !== undefined, ctx);
				const found = await value!.durable.conversation(id, ctx);
				if (found === undefined) throw invalid("args", `sessions: no conversation ${conversation} here`);
				return { harness: value!, conversation: found };
			};
			// Every holder reads: each of the agent thing's ticks gives Read (target §3: an editing tick gives the reading
			// one), and a caller with none is refused. A tick added to the agent thing must give Read too (as Stop and
			// Archive do), or its holders would follow a view they may not read.
			const followed = self.get(Followed, { conversation });
			const resolveMedia = async (ref: MediaRef, ctx: Context) => {
				const { harness, conversation: found } = await open(ctx);
				let entry: EntryId;
				if (ref.kind === "queued") {
					const raw = await until(followed.raw, () => true, ctx);
					const queued = queuedItem(raw, ref.item);
					if (queued !== undefined && queued.mode !== "write") {
						return { part: mediaPart(queued.content, ref.part), blobs: harness.media };
					}
					// A transfer can span placement. Only the same conversation's input submission can name its entry.
					const submission = await harness.durable.submission(ref.item as SubmissionId, ctx);
					const placed = await submission?.status(ctx);
					if (placed?.type !== "input" || placed.conversationId !== id || placed.entry === undefined) {
						throw invalid("args", "sessions: no media there");
					}
					entry = placed.entry;
				} else {
					entry = ref.entry;
				}
				const page = await found.entries({ minEntryId: entry, maxEntryId: entry }, 1, undefined, ctx);
				return { part: mediaPart(entryContent(page.items[0], ref), ref.part), blobs: harness.media };
			};
			// One object per person (the host's principal key): the person's own rows of the conversation's returns.
			const person = principal?.kind === "person" ? principal.person : undefined;
			return {
				view: () => followed.view,
				returned: () => {
					let shown: Returned[] = [];
					return self.derive([followed.returns], ([value]) => {
						// Cast: `returns` is the `ReturnsDoc`'s value, `unknown` on the local contract.
						const rows = (value as { readonly items: readonly ReturnRow[] } | null)?.items ?? [];
						const mine = person === undefined ? [] : rows.filter((row) => row.person === person);
						// Another person's rows changing changes not this one's: the same value, nothing sent.
						if (mine.length === shown.length && mine.every((row, at) => row.item === shown[at]!.item))
							return shown;
						shown = mine.map(({ item, said, mentions }) => ({ item, said, mentions }));
						return shown;
					});
				},
				entries: async (query: EntriesQuery, ctx: Context) => entriesOf((await open(ctx)).conversation, query, ctx),
				mediaInfo: async (request, ctx) => {
					const seek = request.kind === "seek";
					const { part, blobs } = await resolveMedia(seek ? request.ref : request, ctx);
					return mediaInfo(part, blobs, seek ? "seek" : "open");
				},
				media: async ({ ref, ...range }, ctx) => {
					const { part, blobs } = await resolveMedia(ref, ctx);
					return mediaBytes(part, range, blobs);
				},
				// A request id is its sender's own: two people who pick the same id both send, one person's retry once.
				submit: async ({ parts, whenBusy, to, requestId, maxTurns, expectedModel }, ctx) => {
					const author = authorOf(ctx.principal);
					const { text, mentions } = said(parts);
					const { harness, conversation: opened } = await open(ctx);
					const request = `sessions:${author.person}:${requestId}`;
					// Chat mode: words for the people here, unless they ask the session's own agent (`@Pi`).
					if (to === "people" && !mentionsOwnAgent(mentions, session)) {
						const data = {
							author,
							said: text,
							mentions: chatMentions(mentions),
							sentAt: epochNow(),
						};
						await writeChat(harness, opened, data, request, ctx);
						return null;
					}
					// A text starting with `/` may be rewritten at send (a prompt template), so it is expanded too.
					const expansion =
						mentions.length === 0 && !text.startsWith("/") ? undefined : await ctx.get(Expansion, {});
					const chat = await chatDigest(harness, opened, ctx);
					await harness.submit(
						conversation,
						{
							text,
							requestId: request,
							author,
							whenBusy,
							...(expectedModel === undefined ? {} : { expectedModel }),
							...(maxTurns === undefined ? {} : { maxTurns }),
							...(chat === undefined ? {} : { chat: chat.digest }),
							// Expanded inside the submit, once ready: one readiness and one deadline for the send.
							...(expansion === undefined
								? {}
								: {
										mentions: (deadline, context) =>
											expansion.expand({ conversation, text, mentions, deadline }, context),
									}),
						},
						ctx,
					);
					if (chat !== undefined) await markHeard(opened, chat.upTo, ctx);
					return null;
				},
				// Continues an idle conversation after a failed run without duplicating the user's message.
				continueRun: async ({ expectedModel }, ctx) => {
					authorOf(ctx.principal);
					const { harness } = await open(ctx);
					await harness.continueRun(conversation, expectedModel === undefined ? {} : { expectedModel }, ctx);
					return null;
				},
				// Whether the caller's request id was already admitted (an input or a chat write): a page load uses this
				// rather than retrying a send Durable has; another person's id never answers for theirs.
				sent: async ({ requestId }, ctx) => {
					const author = authorOf(ctx.principal);
					const { conversation: opened } = await open(ctx);
					const request = `sessions:${author.person}:${requestId}`;
					const record = await opened.commit((tx) => tx.submissionByRequest(id, request), ctx);
					return record !== undefined;
				},
				// Only its sender: the queued input's author is the caller (by person, so any of their sign-ins). Read from
				// the followed view, which the page offered it from: an input placed or withdrawn since is not in it
				// (`gone`), and one placed between that read and the abort is Durable's `already_placed`.
				withdraw: async ({ item }, ctx) => {
					const caller = authorOf(ctx.principal);
					const raw = await until(followed.raw, () => true, ctx);
					const queued = queuedItem(raw, item);
					if (queued === undefined) return "gone";
					const author = queued.mode === "write" ? undefined : inputAuthor(queued.entry);
					if (author?.kind !== "person" || author.person !== caller.person)
						throw forbidden("sessions: only its sender takes back a queued message");
					const { harness: found } = await open(ctx);
					const result = await found.durable.abortSubmission(queued.id, ctx, id);
					return result === "aborted" ? "withdrawn" : "gone";
				},
				// Takes one back for the caller: true for the one take that removed it (two composers, two devices: one gets
				// it), false when it is gone already or another person's.
				take: async ({ item }, ctx) => {
					const caller = authorOf(ctx.principal);
					const { harness: found } = await open(ctx);
					return found.durable.commit(async (tx) => {
						const kept = (await tx.doc(ReturnsDoc, id)).items;
						const at = kept.findIndex((each) => each.item === item && each.person === caller.person);
						if (at < 0) return false;
						kept.splice(at, 1);
						return true;
					}, ctx);
				},
				// A person's Stop, counted: its subagents' reporters report each stop once.
				abort: async (ctx) => {
					await stopConversation((await open(ctx)).harness, conversation, ctx);
					return null;
				},
				// Answered once the compaction ended; refused when it made no summary (nothing to cut, or a failure).
				compact: async ({ instructions }, ctx) => {
					const { harness: found, conversation: opened } = await open(ctx);
					await compactByHand(found, opened, ctx, instructions);
					return null;
				},
				fork: async ({ at }, ctx) => {
					const { harness, conversation: opened } = await open(ctx);
					const record = await harness.durable.commit((tx) => tx.conversation(id), ctx);
					if (record?.owner !== undefined)
						throw invalid("args", "sessions: can't fork a subagent", {
							message: messages.message("forkSubagent"),
						});
					const query = at === undefined ? {} : { minEntryId: at, maxEntryId: at };
					const [entry] = (await opened.entries(query, 1, undefined, ctx)).items;
					if (entry === undefined)
						throw invalid("args", "sessions: no entry at the fork point", {
							message: messages.message(at === undefined ? "nothingToFork" : "forkEntryMissing"),
						});
					const branch = await opened.fork(entry.id, { ownership: { kind: "ownerless" } }, ctx);
					return conversationKey(branch.id);
				},
				branches: async (_args, ctx) => {
					const { harness } = await open(ctx);
					return harness.durable.commit(async (tx) => {
						const keys: ConversationKey[] = [];
						let cursor: Cursor | undefined;
						do {
							const page = await tx.scanConversations({ order: "descending" }, 100, cursor);
							for (const row of page.items) if (row.owner === undefined) keys.push(conversationKey(row.id));
							cursor = page.next;
						} while (cursor !== undefined);
						return keys;
					}, ctx);
				},
				// A blocking compaction's cancel is a Stop of the conversation, answered as a Stop is; any other's once marked.
				cancelCompaction: async ({ task }, ctx) => {
					await cancelCompaction((await open(ctx)).harness, conversation, task, ctx);
					return null;
				},
			};
		},
		{ admit: admitBySessionAccess(AgentConversation) },
	);
}

/**
 * Who sends a call made by `principal`: the call's own caller (Chord runs a call as its hold's principal), never the
 * principal the object was made for, which another sign-in of the same person shares (by person id) and whose name may
 * be older; never what the page says. The session's own worker and the server are admitted (every tick,
 * `admitBySessionAccess`) but send nothing here: Send is the people's tick, and their code submits through
 * `SessionHarness` with an author of its own.
 */
function authorOf(principal: PiRoamPrincipal | undefined): Extract<InputAuthor, { kind: "person" }> {
	// `undefined`: no principal, which Chord never runs a remote call with; refused all the same, as no person.
	if (principal?.kind !== "person") throw forbidden(`sessions: a ${principal?.kind} sends through SessionHarness`);
	return { kind: "person", person: principal.person, name: principal.name };
}

/**
 * The said text `parts` make (each mention as `@<label>`) and its mentions with where their words are, refused when the
 * text is blank or longer than `SAID_MAX`, or has more than `MENTIONS_MAX` mentions (wire input: `Send` bounds each
 * part and their count, not their sum or kinds).
 */
function said(parts: readonly SendPart[]): { text: string; mentions: PlacedMention[] } {
	let text = "";
	const mentions: PlacedMention[] = [];
	for (const part of parts) {
		if (typeof part === "string") text += part;
		else text = mentioned(text, part, mentions);
		if (text.length > SAID_MAX) throw invalid("args", `sessions: a message is at most ${SAID_MAX} characters`);
		if (mentions.length > MENTIONS_MAX)
			throw invalid("args", `sessions: a message mentions at most ${MENTIONS_MAX} things`, {
				message: messages.message("tooManyMentions", MENTIONS_MAX),
			});
	}
	if (text.trim() === "") throw invalid("args", "sessions: a message says something");
	return { text, mentions };
}

/** `text` with `mention`'s words after it, the mention added to `mentions` with their place. */
function mentioned(text: string, mention: MentionPart, mentions: PlacedMention[]): string {
	const { type, subject, label } = mention;
	const words = `@${label}`;
	mentions.push({ type, subject, label, at: text.length, end: text.length + words.length });
	return text + words;
}

/** A page of `conversation`'s entries, newest last: the ones right before `maxEntry` unless `ascending`. */
async function entriesOf(conversation: Conversation, query: EntriesQuery, context: Context) {
	const order = query.order ?? "descending";
	const page = await conversation.entries(
		{
			...(query.minEntry === undefined ? {} : { minEntryId: query.minEntry }),
			...(query.maxEntry === undefined ? {} : { maxEntryId: query.maxEntry }),
			order,
		},
		query.limit,
		undefined,
		context,
	);
	const items = page.items.map((entry) => shownEntry(entry));
	return { items: order === "descending" ? items.reverse() : items, more: page.next !== undefined };
}

/** Queued item `item` of Durable's view `view` (its `pi.inbox` document), if it is queued there. */
function queuedItem(view: unknown, item: number): InboxItem | undefined {
	// Cast: `view` is Durable's view, `unknown` on the local contract; its `pi.inbox` is Durable's inbox document.
	const inbox = (view as ConversationView | null)?.docs["pi.inbox"] as InboxState | undefined;
	return inbox?.items.find((queued) => queued.id === item);
}

/** Converts a resolved `CompactionPolicy` to its JSON `CompactionPolicySnapshot` form (stripping the hook function). */
function toPolicySnapshot({ softReminder, ...policy }: CompactionPolicy): CompactionPolicySnapshot {
	return softReminder === undefined
		? policy
		: {
				...policy,
				reminderThreshold: softReminder.threshold,
				...(softReminder.band === undefined ? {} : { reminderBand: softReminder.band }),
			};
}
